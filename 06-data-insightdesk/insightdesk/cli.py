"""命令行入口：serve / import / query / export / profile / report / user / backup / restore / samples / version。

所有输出文案三语（--lang、INSIGHTDESK_LANG、系统区域设置，默认中文）。出错时把本地化信息写到标准错误并返回 1。
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import sys

from . import __version__
from .config import Config, load_env_file
from .errors import AppError
from .i18n import LANGS, display_width, fmt_number, system_lang, t


def _pre_lang(argv) -> str:
    """在构建解析器之前先确定语言，这样 --help 也是本地化的。"""
    explicit = None
    for i, a in enumerate(argv):
        if a == "--lang" and i + 1 < len(argv):
            explicit = argv[i + 1]
        elif a.startswith("--lang="):
            explicit = a.split("=", 1)[1]
    return system_lang(explicit)


def build_parser(lang: str) -> argparse.ArgumentParser:
    def T(key, **kw):
        return t("cli." + key, lang, **kw)

    class Fmt(argparse.HelpFormatter):
        def add_usage(self, usage, actions, groups, prefix=None):
            super().add_usage(usage, actions, groups, T("usage") + " " if prefix is None else prefix)

    def mk(factory, *a, **kw):
        """argparse 自带的“usage / options / help”字样也换成所选语言。"""
        q = factory(*a, formatter_class=Fmt, add_help=False, **kw)
        q._positionals.title = T("arguments")
        q._optionals.title = T("options")
        q.add_argument("-h", "--help", action="help", help=T("opt_help"))
        return q

    p = mk(argparse.ArgumentParser, prog="insightdesk", description=T("description"))
    p.add_argument("--lang", choices=LANGS, help=T("opt_lang"))
    p.add_argument("--data-dir", help=T("opt_data_dir"))
    sub = p.add_subparsers(dest="command", metavar="COMMAND", title=T("commands"))

    def sub_add(name, help):
        return mk(sub.add_parser, name, help=help, description=help)

    s = sub_add("serve", help=T("serve"))
    s.add_argument("--host", help=T("opt_host"))
    s.add_argument("--port", type=int, help=T("opt_port"))

    s = sub_add("import", help=T("import"))
    s.add_argument("file")
    s.add_argument("--name", help=T("opt_name"))
    s.add_argument("--mode", choices=("create", "replace", "append"), default="create", help=T("opt_mode"))
    s.add_argument("--dataset", help=T("opt_dataset"))
    s.add_argument("--delimiter", help=T("opt_delimiter"))
    s.add_argument("--encoding", help=T("opt_encoding"))
    s.add_argument("--sheet", help=T("opt_sheet"))
    g = s.add_mutually_exclusive_group()
    g.add_argument("--header", dest="header", action="store_true", default=None, help=T("opt_header"))
    g.add_argument("--no-header", dest="header", action="store_false", help=T("opt_no_header"))
    s.add_argument("--type", action="append", default=[], metavar="COLUMN=TYPE", help=T("opt_type"))
    s.add_argument("--visibility", choices=("private", "viewer", "editor"), default="private", help=T("opt_visibility"))
    s.add_argument("--owner", help=T("opt_owner"))

    s = sub_add("query", help=T("query"))
    s.add_argument("sql")
    s.add_argument("--format", choices=("table", "csv", "json"), default="table", help=T("opt_format"))
    s.add_argument("--limit", type=int, default=1000, help=T("opt_limit"))
    s.add_argument("--param", action="append", default=[], metavar="NAME=VALUE", help=T("opt_param"))

    s = sub_add("export", help=T("export"))
    s.add_argument("dataset", nargs="?", help=T("opt_dataset"))
    s.add_argument("--sql", help=T("opt_sql"))
    s.add_argument("--format", choices=("csv", "json", "xlsx"), help=T("opt_format"))
    s.add_argument("-o", "--output", required=True, help=T("opt_output"))

    s = sub_add("profile", help=T("profile"))
    s.add_argument("dataset", help=T("opt_dataset"))
    s.add_argument("--json", action="store_true", help=T("opt_json"))

    s = sub_add("report", help=T("report"))
    s.add_argument("dashboard", help=T("opt_dashboard"))
    s.add_argument("-o", "--output", required=True, help=T("opt_output"))

    s = sub_add("user", help=T("user"))
    us = s.add_subparsers(dest="user_command", metavar="ACTION", title=T("commands"))
    def us_add(name, help):
        return mk(us.add_parser, name, help=help, description=help)

    a = us_add("add", help=T("user_add"))
    a.add_argument("username")
    a.add_argument("--role", choices=("admin", "editor", "viewer"), default="viewer", help=T("opt_role"))
    a.add_argument("--display-name", help=T("opt_display_name"))
    a.add_argument("--password-stdin", action="store_true", help=T("opt_password_stdin"))
    a = us_add("passwd", help=T("user_passwd"))
    a.add_argument("username")
    a.add_argument("--password-stdin", action="store_true", help=T("opt_password_stdin"))
    us_add("list", help=T("user_list"))

    s = sub_add("backup", help=T("backup"))
    s.add_argument("-o", "--output", required=True, help=T("opt_output"))
    s = sub_add("restore", help=T("restore"))
    s.add_argument("file")
    s.add_argument("--yes", action="store_true", help=T("opt_yes"))
    sub_add("samples", help=T("samples"))
    sub_add("version", help=T("version"))
    return p


def print_table(columns, rows, out, lang: str):
    """按终端显示宽度对齐（中日文全角字符占两格）。"""
    def cell(v):
        if v is None:
            return ""
        if isinstance(v, float):
            return fmt_number(v, lang, 6)
        return str(v).replace("\n", "\\n").replace("\r", "\\r").replace("\t", " ")[:80]
    data = [[cell(v) for v in r] for r in rows]
    heads = [str(c) for c in columns]
    widths = [max([display_width(h)] + [display_width(r[i]) for r in data]) for i, h in enumerate(heads)]

    def line(cells):
        return "  ".join(c + " " * (w - display_width(c)) for c, w in zip(cells, widths)).rstrip()
    out.write(line(heads) + "\n")
    out.write("  ".join("-" * w for w in widths) + "\n")
    for r in data:
        out.write(line(r) + "\n")


def _read_password(args, lang, confirm=True) -> str:
    """口令从标准输入或交互式提示读取，绝不放在命令行参数里（会出现在进程列表和 shell 历史中）。"""
    if getattr(args, "password_stdin", False):
        return sys.stdin.readline().rstrip("\r\n")
    pw = getpass.getpass(t("cli.prompt_password", lang))
    if confirm and getpass.getpass(t("cli.prompt_password_again", lang)) != pw:
        raise AppError("password_mismatch")
    return pw


def _find(meta, table, key, name_col="name"):
    row = None
    if str(key).isdigit():
        row = meta.execute("SELECT * FROM %s WHERE id = ?" % table, (int(key),)).fetchone()
    if row is None and table == "datasets":
        row = meta.execute("SELECT * FROM datasets WHERE table_name = ?", (key,)).fetchone()
    if row is None:
        rows = meta.execute("SELECT * FROM %s WHERE %s = ?" % (table, name_col), (key,)).fetchall()
        if len(rows) > 1:
            raise AppError("ambiguous_name", name=key)
        row = rows[0] if rows else None
    if row is None:
        raise AppError("not_found")
    return row


def _kv(items, lang):
    out = {}
    for it in items:
        if "=" not in it:
            raise AppError("invalid_input", field=it)
        k, v = it.split("=", 1)
        out[k] = v
    return out


def run(args, lang: str, out, err) -> int:
    def T(key, **kw):
        return t("cli." + key, lang, **kw)

    if args.command == "version":
        out.write("InsightDesk %s\n" % __version__)
        return 0
    cfg = Config.from_env(data_dir=args.data_dir, host=getattr(args, "host", None), port=getattr(args, "port", None))
    from .app import App
    from .auth import SYSTEM
    app = App(cfg)

    if args.command == "serve":
        from .server import serve

        def ready(srv):
            host, port = srv.server_address[:2]
            shown = "localhost" if host in ("127.0.0.1", "::1") else host
            out.write(T("serving", url="http://%s:%d" % (shown, port), data=app.data_dir) + "\n")
            if host not in ("127.0.0.1", "::1", "localhost"):
                out.write(T("warn_public") + "\n")
            with app.meta() as m:
                if m.execute("SELECT count(*) FROM users").fetchone()[0] == 0:
                    out.write(T("first_run") + "\n")
            out.flush()
        code = serve(app, ready)
        out.write(T("stopped") + "\n")
        return code

    if args.command == "import":
        from . import importer
        from .auth import principal_for_user
        if not os.path.isfile(args.file):
            raise AppError("file_not_found", path=args.file)
        options = {}
        if args.delimiter:
            options["delimiter"] = args.delimiter
        if args.encoding:
            options["encoding"] = args.encoding
        if args.sheet:
            options["sheet"] = int(args.sheet) if args.sheet.isdigit() else args.sheet
        if args.header is not None:
            options["header"] = args.header
        principal = SYSTEM
        with app.meta() as m:
            owner = m.execute("SELECT * FROM users WHERE username = ?", (args.owner,)).fetchone() if args.owner \
                else m.execute("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id").fetchone()
            if args.owner and not owner:
                raise AppError("not_found")
            if owner:
                p = principal_for_user(owner)
                p.role = "admin"   # 命令行是受信任的运维入口：以该用户为所有者，但不受角色限制
                principal = p
            spec = {"mode": args.mode, "visibility": args.visibility}
            if args.name:
                spec["name"] = args.name
            if args.mode != "create":
                if not args.dataset:
                    raise AppError("invalid_input", field="--dataset")
                spec["dataset_id"] = _find(m, "datasets", args.dataset)["id"]
        source = importer.open_source(args.file, os.path.basename(args.file), options)
        overrides = _kv(args.type, lang)
        if overrides:
            analysis = importer.analyze(source)
            names = {c["name"].lower(): c for c in analysis["columns"]}
            for k, v in overrides.items():
                if k.lower() not in names:
                    raise AppError("unknown_column", name=k)
                names[k.lower()]["type"] = v
            spec["columns"] = analysis["columns"]
        res = importer.run_import(app, principal, source, spec, os.path.basename(args.file))
        out.write(T("imported", rows=fmt_number(res["rows"], lang), name=res["name"], table=res["table_name"]) + "\n")
        e = res["errors"]
        if e["total"] or e["short_rows"] or e["long_rows"]:
            out.write(T("import_errors", cells=fmt_number(e["total"], lang), short=fmt_number(e["short_rows"], lang),
                        long=fmt_number(e["long_rows"], lang)) + "\n")
            for s in e["samples"][:10]:
                if s["kind"] == "bad_value":
                    out.write("  " + T("import_error_cell", line=s["line"], column=s["column"], value=s["value"],
                                       type=t("type." + s["type"], lang)) + "\n")
                else:
                    out.write("  " + T("import_error_shape", line=s["line"], got=s["got"],
                                       expected=s["expected"]) + "\n")
        return 0

    if args.command in ("query", "export"):
        from .sandbox import Sandbox
        from . import db as dbm
        sb = Sandbox(app, SYSTEM)
        if args.command == "query":
            res = sb.execute(args.sql, _kv(args.param, lang) or None, limit=max(1, args.limit))
            if args.format == "json":
                json.dump([dict(zip(res.columns, r)) for r in res.rows], out, ensure_ascii=False, indent=1)
                out.write("\n")
            elif args.format == "csv":
                import csv
                from .export import guard_cell
                w = csv.writer(out)
                w.writerow(res.columns)
                for r in res.rows:
                    w.writerow(["" if v is None else guard_cell(v) for v in r])
            else:
                print_table(res.columns, res.rows, out, lang)
                err.write(T("rows_shown", n=fmt_number(len(res.rows), lang), ms=res.elapsed_ms) +
                          (" " + T("more_rows") if res.has_more else "") + "\n")
            return 0
        from .export import export_rows
        if bool(args.dataset) == bool(args.sql):
            raise AppError("export_needs_one_source")
        if args.sql:
            sql, name = args.sql, "query"
        else:
            with app.meta() as m:
                row = _find(m, "datasets", args.dataset)
            sql, name = "SELECT * FROM %s" % dbm.qi(row["table_name"]), row["name"]
        fmt = args.format or os.path.splitext(args.output)[1].lstrip(".").lower()
        if fmt not in ("csv", "json", "xlsx"):
            raise AppError("invalid_input", field="--format")
        with sb.cursor(sql, timeout=3600) as (cols, cur, _st):
            tmp = args.output + ".part"
            try:
                with open(tmp, "wb") as f:
                    info = export_rows(fmt, cols, cur, f, 10 ** 12, name)
                os.replace(tmp, args.output)
            except BaseException:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                raise
        out.write(T("exported", rows=fmt_number(info["rows"], lang), path=args.output) + "\n")
        if info["truncated"]:
            out.write(T("export_truncated") + "\n")
        return 0

    if args.command == "profile":
        from . import profile as prof
        from .datasets import get_columns
        with app.meta() as m:
            row = _find(m, "datasets", args.dataset)
            cols = get_columns(m, row["id"])
        data = prof.get_profile(app, row, cols)
        if args.json:
            json.dump(data, out, ensure_ascii=False, indent=1)
            out.write("\n")
            return 0
        out.write(T("profile_head", name=row["name"], rows=fmt_number(data["row_count"], lang),
                    cols=data["column_count"]) + "\n")
        table = []
        for c in data["columns"]:
            table.append([c["name"], t("type." + c["type"], lang), "%.1f%%" % c["missing_pct"],
                          fmt_number(c["distinct"], lang),
                          "" if c.get("min") is None else c["min"], "" if c.get("max") is None else c["max"],
                          "" if c.get("mean") is None else fmt_number(c["mean"], lang, 4),
                          "" if c.get("median") is None else fmt_number(c["median"], lang, 4)])
        print_table([T("col_column"), T("col_type"), T("col_missing"), T("col_distinct"), T("col_min"),
                     T("col_max"), T("col_mean"), T("col_median")], table, out, lang)
        notes = [(None, w) for w in data["warnings"]] + [(c["name"], w) for c in data["columns"]
                                                         for w in c["warnings"]]
        if notes:
            out.write("\n" + T("quality_head") + "\n")
            for name, w in notes:
                msg = t("quality." + w["code"], lang, count=fmt_number(w.get("count", 0), lang), pct=w.get("pct", ""))
                out.write("  - %s%s\n" % (name + ": " if name else "", msg))
        return 0

    if args.command == "report":
        from .report import render_dashboard
        with app.meta() as m:
            row = _find(m, "dashboards", args.dashboard)
        html, summary = render_dashboard(app, SYSTEM, row, None, lang)
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(html)
        failed = sum(1 for x in summary["tiles"] if x.get("error"))
        out.write(T("report_written", path=args.output, tiles=len(summary["tiles"])) + "\n")
        if failed:
            err.write(T("report_tiles_failed", n=failed) + "\n")
            return 1
        return 0

    if args.command == "user":
        from . import auth
        from . import db as dbm
        with app.meta() as m:
            if args.user_command == "list":
                rows = m.execute("SELECT * FROM users ORDER BY id").fetchall()
                print_table([T("col_id"), T("col_username"), T("col_display_name"), T("col_role"), T("col_active"),
                             T("col_last_login")],
                            [[r["id"], r["username"], r["display_name"], t("role." + r["role"], lang),
                              T("yes") if r["active"] else T("no"), r["last_login_at"] or ""] for r in rows],
                            out, lang)
                return 0
            if args.user_command == "add":
                auth.validate_username(args.username)
                pw = _read_password(args, lang)
                with dbm.tx(m):
                    uid = auth.create_user(m, args.username, pw, args.role, args.display_name, lang)
                    app.audit(SYSTEM, "user.create", "user:%d" % uid, {"username": args.username, "via": "cli"},
                              conn=m)
                out.write(T("user_added", name=args.username, role=t("role." + args.role, lang)) + "\n")
                return 0
            if args.user_command == "passwd":
                row = m.execute("SELECT * FROM users WHERE username = ?", (args.username,)).fetchone()
                if not row:
                    raise AppError("not_found")
                pw = _read_password(args, lang)
                with dbm.tx(m):
                    auth.set_password(m, row["id"], pw)
                    app.audit(SYSTEM, "user.reset_password", "user:%d" % row["id"], {"via": "cli"}, conn=m)
                out.write(T("password_changed", name=row["username"]) + "\n")
                return 0
        raise AppError("cli_usage")

    if args.command == "backup":
        from . import backup
        backup.create_backup(app, os.path.abspath(args.output))
        out.write(T("backup_written", path=args.output) + "\n")
        return 0

    if args.command == "restore":
        from . import backup
        if not os.path.isfile(args.file):
            raise AppError("file_not_found", path=args.file)
        if not args.yes:
            err.write(T("restore_confirm") + "\n")
            return 1
        info = backup.restore_backup(app, args.file, require_admin=False)
        out.write(T("restored", time=info.get("created_at") or "?") + "\n")
        return 0

    if args.command == "samples":
        from . import samples
        from .auth import principal_for_user
        principal = SYSTEM
        with app.meta() as m:
            owner = m.execute("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id").fetchone()
        if owner:
            principal = principal_for_user(owner)
        res = samples.load_samples(app, principal, lang)
        out.write(T("samples_loaded", n=len(res["datasets"]), charts=len(res["charts"])) + "\n")
        return 0
    raise AppError("cli_usage")


def main(argv=None, out=None, err=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    out = out or sys.stdout
    err = err or sys.stderr
    load_env_file()
    lang = _pre_lang(argv)
    parser = build_parser(lang)
    try:
        args = parser.parse_args(argv)
    except SystemExit as e:
        return int(e.code or 0)
    if not args.command or (args.command == "user" and not args.user_command):
        parser.print_help(err)
        return 2
    try:
        return run(args, lang, out, err)
    except AppError as e:
        err.write(t("cli.error", lang, message=e.message(lang)) + "\n")
        return 1
    except BrokenPipeError:
        return 0
    except KeyboardInterrupt:
        return 130
    except OSError as e:
        err.write(t("cli.error", lang, message="%s: %s" % (type(e).__name__, e)) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
