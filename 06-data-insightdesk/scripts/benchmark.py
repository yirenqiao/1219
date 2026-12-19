#!/usr/bin/env python3
"""性能基准：生成一个大 CSV（默认 200 万行，约 200 MB），依次测量导入、画像、分组查询、仪表盘渲染的耗时与峰值内存。

用法：python scripts/benchmark.py [--rows 2000000] [--dir 临时目录]
所有文件都写在 --dir 指定的目录里（默认是系统临时目录下新建的目录），结束后自动删除。
"""
import argparse
import os
import random
import resource
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from insightdesk import auth, dashboards, datasets, importer, profile, query  # noqa: E402
from insightdesk.app import App  # noqa: E402
from insightdesk.config import Config  # noqa: E402
from insightdesk.report import render_dashboard  # noqa: E402
from insightdesk.sandbox import Sandbox  # noqa: E402


def rss_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def generate(path, rows):
    rnd = random.Random(1)
    regions = ["华东", "华南", "华北", "西南", "华中", "東京", "大阪", "North America", "Europe", "LATAM"]
    cats = ["electronics", "apparel", "home", "grocery", "books", "beauty", "toys", "sports"]
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write("order_id,order_ts,customer_id,region,category,quantity,unit_price,amount,is_member,comment\n")
        buf = []
        for i in range(rows):
            qty = rnd.randint(1, 9)
            price = rnd.randint(100, 99999) / 100
            buf.append("SO%09d,2025-%02d-%02d %02d:%02d:%02d,C%07d,%s,%s,%d,%.2f,%.2f,%s,\"note %d, with a comma and some padding text\"\n" % (
                i, rnd.randint(1, 12), rnd.randint(1, 28), rnd.randint(0, 23), rnd.randint(0, 59), rnd.randint(0, 59), rnd.randint(1, 300000),
                regions[i % 10], cats[rnd.randint(0, 7)], qty, price, qty * price, "true" if i % 3 else "false", i))
            if len(buf) >= 50000:
                f.write("".join(buf))
                buf = []
        f.write("".join(buf))


def timed(label, fn, results):
    t0 = time.perf_counter()
    out = fn()
    dt = time.perf_counter() - t0
    results.append((label, dt, rss_mb()))
    print("%-46s %8.2f s   peak RSS %7.1f MB" % (label, dt, rss_mb()), flush=True)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", type=int, default=2000000)
    ap.add_argument("--dir")
    args = ap.parse_args()
    work = tempfile.mkdtemp(prefix="insightdesk-bench-", dir=args.dir)
    results = []
    try:
        csv_path = os.path.join(work, "big.csv")
        timed("generate CSV (%d rows)" % args.rows, lambda: generate(csv_path, args.rows), results)
        print("file size: %.1f MB, baseline RSS %.1f MB" % (os.path.getsize(csv_path) / 1e6, rss_mb()))
        app = App(Config(data_dir=os.path.join(work, "data"), scheduler=False, access_log=False, query_timeout=120))
        with app.meta() as m:
            auth.create_user(m, "bench", "benchmark-password", "admin")
            p = auth.principal_for_user(m.execute("SELECT * FROM users").fetchone())
        res = timed("import (infer + convert + insert)", lambda: importer.import_file(app, p, csv_path, {"name": "big"}), results)
        assert res["rows"] == args.rows and res["errors"]["total"] == 0, res["errors"]
        print("data.db size: %.1f MB" % (os.path.getsize(app.data_path) / 1e6))
        with app.meta() as m:
            ds = datasets.get_dataset(m, res["dataset_id"], p)
            cols = datasets.get_columns(m, ds["id"])
        prof = timed("profile (10 columns, exact)", lambda: profile.get_profile(app, ds, cols), results)
        assert prof["row_count"] == args.rows
        src = {"type": "dataset", "id": ds["id"]}
        sb = Sandbox(app, p)
        timed("group by region: count/sum/avg", lambda: query.run_query(app, p, src, {"dimensions": ["region"], "measures": [
            {"agg": "count"}, {"agg": "sum", "column": "amount"}, {"agg": "avg", "column": "unit_price"}]}, "en"), results)
        timed("group by month x category: sum", lambda: query.run_query(app, p, src, {"dimensions": [{"column": "order_ts", "bucket": "month"}, "category"],
                                                                                    "measures": [{"agg": "sum", "column": "amount"}]}, "en"), results)
        timed("group by category: median + p95", lambda: query.run_query(app, p, src, {"dimensions": ["category"], "measures": [
            {"agg": "median", "column": "amount"}, {"agg": "p95", "column": "amount"}]}, "en"), results)
        timed("top 10 customers + other (300k groups)", lambda: query.run_query(app, p, src, {"dimensions": ["customer_id"], "measures": [
            {"agg": "sum", "column": "amount"}], "top_n": {"n": 10, "other": True}}, "en"), results)
        timed("filtered count (text contains)", lambda: query.run_query(app, p, src, {"measures": [{"agg": "count"}], "filters": [
            {"column": "comment", "op": "contains", "value": "note 1999"}]}, "en"), results)
        timed("SQL: page at offset 1,000,000", lambda: sb.execute("SELECT * FROM big", limit=200, offset=1000000), results)
        specs = [
            ("kpi", {"query": {"measures": [{"agg": "sum", "column": "amount"}]}, "chart": {"type": "kpi", "compare": {"date_column": "order_ts", "mode": "last", "n": 30, "unit": "day", "anchor": "latest"}}}),
            ("bar", {"query": {"dimensions": [{"column": "order_ts", "bucket": "month"}, "category"], "measures": [{"agg": "sum", "column": "amount"}]}, "chart": {"type": "bar", "stacked": True}}),
            ("line", {"query": {"dimensions": [{"column": "order_ts", "bucket": "week"}], "measures": [{"agg": "count"}]}, "chart": {"type": "line"}}),
            ("donut", {"query": {"dimensions": ["region"], "measures": [{"agg": "count"}]}, "chart": {"type": "donut"}}),
            ("heatmap", {"query": {"dimensions": ["region", "category"], "measures": [{"agg": "avg", "column": "amount"}]}, "chart": {"type": "heatmap"}}),
            ("histogram", {"query": {}, "chart": {"type": "histogram", "column": "amount"}}),
            ("scatter", {"query": {}, "chart": {"type": "scatter", "x": "unit_price", "y": "amount", "color": "category"}}),
        ]
        tiles = []
        for name, spec in specs:
            spec["source"] = src
            c = timed("save chart: " + name, lambda: dashboards.save_chart(app, p, {"name": name, "spec": spec}), results)
            tiles.append({"id": name, "type": "chart", "chart_id": c["id"], "w": 6, "h": 3})
        d = dashboards.save_dashboard(app, p, {"name": "bench", "tiles": tiles})
        with app.meta() as m:
            row = m.execute("SELECT * FROM dashboards WHERE id = ?", (d["id"],)).fetchone()
        app.bump()
        html, summary = timed("dashboard report, cold cache (7 tiles)", lambda: render_dashboard(app, p, row, None, "en"), results)
        assert not any(t.get("error") for t in summary["tiles"]), summary
        timed("dashboard report, warm cache", lambda: render_dashboard(app, p, row, None, "en"), results)
        print("report size: %.1f KB" % (len(html) / 1e3))
        print("\npeak RSS overall: %.1f MB" % rss_mb())
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
