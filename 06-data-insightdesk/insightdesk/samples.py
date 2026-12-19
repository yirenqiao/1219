"""示例数据：电商订单、网站流量、人事三套数据，由固定种子生成（每次生成的内容完全相同），
并附带几张图表和一个示例仪表盘。分类取值按所选语言生成，列名统一用英文，方便写 SQL。"""
from __future__ import annotations

import random
from datetime import date, timedelta

from .auth import Principal, require_role
from .dashboards import save_chart, save_dashboard
from .importer import run_import
from .readers import Source

SEED = 20261219
END_DATE = date(2026, 11, 29)   # 周日：按周汇总时最后一周是完整的
_L = {"zh": 0, "ja": 1, "en": 2}

TEXT = {
    "orders_name": ("示例·电商订单", "サンプル：EC注文", "Sample: E-commerce orders"),
    "orders_desc": ("一年的订单明细：地区、品类、金额、支付方式与订单状态。",
                    "1年分の注文明細：地域、カテゴリ、金額、支払方法、注文ステータス。",
                    "One year of order lines: region, category, amount, payment method and status."),
    "traffic_name": ("示例·网站流量", "サンプル：サイトトラフィック", "Sample: Web traffic"),
    "traffic_desc": ("按日、渠道、设备汇总的访问、跳出率与转化。", "日別・チャネル別・デバイス別のセッション、直帰率、コンバージョン。",
                     "Daily sessions, bounce rate and conversions by channel and device."),
    "hr_name": ("示例·员工花名册", "サンプル：従業員名簿", "Sample: Employees"),
    "hr_desc": ("员工的部门、职级、入职日期、薪资与绩效。", "従業員の部署、等級、入社日、給与、評価。",
                "Employees with department, level, hire date, salary and performance."),
    "dash_name": ("示例·经营概览", "サンプル：経営ダッシュボード", "Sample: Business overview"),
    "dash_desc": ("由示例数据生成，可以随意修改或删除。", "サンプルデータから作成されています。自由に編集・削除できます。",
                  "Built from the sample data. Feel free to edit or delete it."),
    "dash_text": ("## 说明\n这个仪表盘展示**订单**与**流量**两套示例数据。\n\n- 顶部的筛选器会作用到所有包含对应列的图表\n- 点击右上角“编辑”可以拖动、缩放磁贴",
                  "## 説明\nこのダッシュボードは**注文**と**トラフィック**のサンプルデータを表示します。\n\n- 上部のフィルターは該当する列を持つすべてのグラフに適用されます\n- 右上の「編集」でタイルの移動・サイズ変更ができます",
                  "## About\nThis dashboard shows the **orders** and **traffic** sample data.\n\n- The filters at the top apply to every chart that has the matching column\n- Click “Edit” to drag and resize tiles"),
    "c_revenue": ("近 30 天销售额", "直近30日の売上", "Revenue, last 30 days"),
    "c_monthly": ("月度销售额（按品类）", "月次売上（カテゴリ別）", "Monthly revenue by category"),
    "c_region": ("各地区销售额", "地域別売上", "Revenue by region"),
    "c_payment": ("支付方式占比", "支払方法の構成比", "Payment method share"),
    "c_sessions": ("每周访问量（按渠道）", "週次セッション数（チャネル別）", "Weekly sessions by channel"),
    "c_heat": ("渠道 × 设备 转化数", "チャネル × デバイス コンバージョン数", "Conversions: channel × device"),
    "c_salary": ("薪资分布", "給与の分布", "Salary distribution"),
    "c_scatter": ("年龄与薪资", "年齢と給与", "Age vs. salary"),
    "f_region": ("地区", "地域", "Region"),
    "f_date": ("订单日期", "注文日", "Order date"),
}
REGIONS = [("华东", "関東", "East"), ("华南", "関西", "South"), ("华北", "東北", "North"), ("西南", "九州", "West"),
           ("华中", "中部", "Central")]
CATEGORIES = [("数码", "家電", "Electronics"), ("服饰", "ファッション", "Apparel"), ("家居", "インテリア", "Home"),
              ("食品", "食品", "Grocery"), ("图书", "書籍", "Books"), ("美妆", "コスメ", "Beauty")]
PRODUCTS = {
    0: [("无线耳机", "ワイヤレスイヤホン", "Wireless earbuds", 399), ("机械键盘", "メカニカルキーボード", "Mechanical keyboard", 529),
        ("充电宝", "モバイルバッテリー", "Power bank", 129), ("智能手表", "スマートウォッチ", "Smart watch", 1299)],
    1: [("纯棉T恤", "コットンTシャツ", "Cotton T-shirt", 79), ("牛仔裤", "デニムパンツ", "Jeans", 239), ("羽绒服", "ダウンジャケット", "Down jacket", 699)],
    2: [("台灯", "デスクライト", "Desk lamp", 159), ("收纳箱", "収納ボックス", "Storage box", 49), ("乳胶枕", "ラテックス枕", "Latex pillow", 269)],
    3: [("挂耳咖啡", "ドリップコーヒー", "Drip coffee", 59), ("坚果礼盒", "ナッツギフト", "Nut gift box", 128), ("绿茶", "緑茶", "Green tea", 88)],
    4: [("数据分析入门", "データ分析入門", "Intro to data analysis", 69), ("科幻小说集", "SF短編集", "Sci-fi anthology", 45)],
    5: [("防晒霜", "日焼け止め", "Sunscreen", 119), ("面膜", "フェイスマスク", "Face mask", 99), ("口红", "リップ", "Lipstick", 189)],
}
PAYMENTS = [("支付宝", "クレジットカード", "Credit card"), ("微信支付", "コード決済", "Mobile wallet"),
            ("银行卡", "銀行振込", "Bank transfer"), ("货到付款", "代金引換", "Cash on delivery")]
STATUSES = [("已完成", "完了", "completed"), ("已退款", "返金済み", "refunded"), ("已取消", "キャンセル", "cancelled")]
CHANNELS = [("自然搜索", "自然検索", "Organic search"), ("付费广告", "有料広告", "Paid ads"), ("社交媒体", "SNS", "Social"),
            ("邮件", "メール", "Email"), ("直接访问", "ダイレクト", "Direct")]
DEVICES = [("手机", "スマートフォン", "Mobile"), ("电脑", "PC", "Desktop"), ("平板", "タブレット", "Tablet")]
DEPARTMENTS = [("研发", "開発", "Engineering"), ("销售", "営業", "Sales"), ("市场", "マーケティング", "Marketing"),
               ("客服", "カスタマーサポート", "Support"), ("财务", "経理", "Finance"), ("人事", "人事", "HR")]
LEVELS = ["P1", "P2", "P3", "P4", "P5"]
CITIES = [("上海", "東京", "New York"), ("北京", "大阪", "London"), ("深圳", "名古屋", "Singapore"),
          ("成都", "福岡", "Berlin"), ("杭州", "札幌", "Toronto")]
GENDERS = [("女", "女性", "Female"), ("男", "男性", "Male")]


class ListSource(Source):
    """内存里的行数据，走与文件导入完全相同的管线。"""
    fmt = "sample"

    def __init__(self, header, rows):
        self.header, self._rows, self.options = list(header), rows, {}

    def rows(self):
        for i, r in enumerate(self._rows, 1):
            yield i, r


def gen_orders(lang: str, n: int = 6000):
    rnd = random.Random(SEED)
    k = _L[lang]
    header = ["order_id", "order_date", "customer_id", "region", "category", "product", "quantity", "unit_price",
              "discount", "amount", "payment_method", "status", "is_member"]
    rows = []
    start = END_DATE - timedelta(days=363)   # 2025-12-01，周一
    for i in range(n):
        # 越靠近现在订单越多，周末略多，11 月有一个促销高峰
        while True:
            d = start + timedelta(days=int(364 * rnd.random() ** 0.8))
            w = 1.25 if d.weekday() >= 5 else 1.0
            if d.month == 11 and 8 <= d.day <= 12:
                w *= 2.2
            if rnd.random() < w / 2.75:
                break
        ci = rnd.choices(range(6), weights=[26, 22, 16, 18, 8, 10])[0]
        p = rnd.choice(PRODUCTS[ci])
        qty = rnd.choices([1, 2, 3, 4, 5, 10], weights=[55, 22, 10, 6, 5, 2])[0]
        price = round(p[3] * rnd.uniform(0.9, 1.1), 2)
        member = rnd.random() < 0.42
        discount = rnd.choice([0, 0, 0, 0.05, 0.1, 0.15]) + (0.05 if member else 0)
        amount = round(qty * price * (1 - discount), 2)
        status = rnd.choices(STATUSES, weights=[90, 6, 4])[0][k]
        rows.append(["SO%06d" % (100001 + i), d.isoformat(), "C%05d" % rnd.randint(1, 1800),
                     rnd.choices(REGIONS, weights=[32, 24, 20, 12, 12])[0][k], CATEGORIES[ci][k], p[k], qty, price,
                     round(discount, 2), amount, rnd.choices(PAYMENTS, weights=[40, 38, 15, 7])[0][k], status,
                     "true" if member else "false"])
    rows.sort(key=lambda r: (r[1], r[0]))
    types = ["text", "date", "text", "text", "text", "text", "integer", "real", "real", "real", "text", "text",
             "boolean"]
    return header, rows, types


def gen_traffic(lang: str, days: int = 364):
    rnd = random.Random(SEED + 1)
    k = _L[lang]
    header = ["date", "channel", "device", "sessions", "users", "pageviews", "bounce_rate", "avg_session_seconds",
              "conversions"]
    base = {0: 900, 1: 520, 2: 380, 3: 160, 4: 440}
    share = {0: 0.62, 1: 0.31, 2: 0.07}
    rows = []
    start = END_DATE - timedelta(days=days - 1)
    for i in range(days):
        d = start + timedelta(days=i)
        trend = 1 + 0.5 * i / days
        season = 0.85 if d.weekday() >= 5 else 1.0
        for c in range(5):
            for dv in range(3):
                sessions = max(1, int(base[c] * share[dv] * trend * season * rnd.uniform(0.8, 1.2)))
                users = max(1, int(sessions * rnd.uniform(0.72, 0.9)))
                bounce = round(min(0.95, max(0.1, rnd.gauss(0.46 + 0.08 * (dv == 0) - 0.05 * (c == 3), 0.05))), 4)
                conv = int(sessions * rnd.uniform(0.01, 0.035) * (1.4 if c == 3 else 1) * (0.7 if dv == 0 else 1))
                rows.append([d.isoformat(), CHANNELS[c][k], DEVICES[dv][k], sessions, users,
                             int(sessions * rnd.uniform(2.1, 4.2)), bounce, round(rnd.uniform(45, 260), 1), conv])
    types = ["date", "text", "text", "integer", "integer", "integer", "real", "real", "integer"]
    return header, rows, types


def gen_employees(lang: str, n: int = 800):
    rnd = random.Random(SEED + 2)
    k = _L[lang]
    header = ["employee_id", "department", "level", "city", "gender", "age", "hire_date", "salary",
              "performance_score", "is_active", "termination_date"]
    rows = []
    for i in range(n):
        dep = rnd.choices(range(6), weights=[34, 24, 12, 16, 7, 7])[0]
        lv = rnd.choices(range(5), weights=[22, 30, 26, 15, 7])[0]
        age = min(60, max(21, int(rnd.gauss(27 + lv * 3.5, 4))))
        hire = END_DATE - timedelta(days=rnd.randint(20, 365 * 9))
        salary = int(round((9000 + lv * 6500) * (1.25 if dep == 0 else 1.0) * rnd.uniform(0.85, 1.25), -2))
        active = rnd.random() > 0.14
        term = "" if active else (hire + timedelta(days=rnd.randint(60, max(61, (END_DATE - hire).days)))).isoformat()
        score = "" if rnd.random() < 0.05 else round(min(5, max(1, rnd.gauss(3.4, 0.7))), 1)
        rows.append(["E%04d" % (1001 + i), DEPARTMENTS[dep][k], LEVELS[lv], rnd.choice(CITIES)[k],
                     rnd.choice(GENDERS)[k], age, hire.isoformat(), salary, score,
                     "true" if active else "false", term])
    types = ["text", "text", "text", "text", "text", "integer", "date", "integer", "real", "boolean", "date"]
    return header, rows, types


def _tx(key, lang):
    return TEXT[key][_L[lang]]


def load_samples(app, principal: Principal, lang: str = "zh", ip: str = "") -> dict:
    """一键载入三套示例数据、八张图表和一个仪表盘。重复载入会创建新的副本（表名自动加序号）。"""
    require_role(principal, "editor")
    lang = lang if lang in _L else "zh"
    ids = {}
    for key, table, gen in (("orders", "sample_orders", gen_orders), ("traffic", "sample_traffic", gen_traffic),
                            ("hr", "sample_employees", gen_employees)):
        header, rows, types = gen(lang)
        with app.meta() as m:
            base, name, n = table, table, 2
            while m.execute("SELECT 1 FROM datasets WHERE table_name = ?", (name,)).fetchone():
                name = "%s_%d" % (base, n)
                n += 1
        spec = {"mode": "create", "name": _tx(key + "_name", lang), "description": _tx(key + "_desc", lang),
                "visibility": "viewer", "table_name": name,
                "columns": [{"index": i, "name": h, "type": t} for i, (h, t) in enumerate(zip(header, types))]}
        ids[key] = run_import(app, principal, ListSource(header, rows), spec, "sample", ip=ip)["dataset_id"]

    def ds(key):
        return {"type": "dataset", "id": ids[key]}

    completed = STATUSES[0][_L[lang]]
    charts = [
        ("c_revenue", {"source": ds("orders"), "query": {"measures": [{"agg": "sum", "column": "amount"}],
                                                         "filters": [{"column": "status", "op": "eq",
                                                                      "value": completed}]},
                       "chart": {"type": "kpi", "compare": {"date_column": "order_date", "mode": "last", "n": 30,
                                                            "unit": "day", "anchor": "latest"}}}, 4, 2),
        ("c_payment", {"source": ds("orders"), "query": {"dimensions": [{"column": "payment_method"}],
                                                         "measures": [{"agg": "count"}]},
                       "chart": {"type": "donut"}}, 4, 2),
        ("c_region", {"source": ds("orders"), "query": {"dimensions": [{"column": "region"}],
                                                        "measures": [{"agg": "sum", "column": "amount"}]},
                      "chart": {"type": "bar", "horizontal": True}}, 4, 2),
        ("c_monthly", {"source": ds("orders"), "query": {"dimensions": [{"column": "order_date", "bucket": "month"},
                                                                        {"column": "category"}],
                                                         "measures": [{"agg": "sum", "column": "amount"}]},
                       "chart": {"type": "bar", "stacked": True}}, 8, 3),
        ("c_heat", {"source": ds("traffic"), "query": {"dimensions": [{"column": "channel"}, {"column": "device"}],
                                                       "measures": [{"agg": "sum", "column": "conversions"}]},
                    "chart": {"type": "heatmap"}}, 4, 3),
        ("c_sessions", {"source": ds("traffic"), "query": {"dimensions": [{"column": "date", "bucket": "week"},
                                                                          {"column": "channel"}],
                                                           "measures": [{"agg": "sum", "column": "sessions"}]},
                        "chart": {"type": "line"}}, 12, 3),
        ("c_salary", {"source": ds("hr"), "query": {}, "chart": {"type": "histogram", "column": "salary",
                                                                "bins": 20}}, 6, 3),
        ("c_scatter", {"source": ds("hr"), "query": {}, "chart": {"type": "scatter", "x": "age", "y": "salary",
                                                                 "color": "department"}}, 6, 3),
    ]
    tiles = [{"id": "intro", "type": "text", "text": _tx("dash_text", lang), "w": 12, "h": 1}]
    chart_ids = []
    for key, spec, w, h in charts:
        c = save_chart(app, principal, {"name": _tx(key, lang), "visibility": "viewer", "spec": spec}, ip=ip)
        chart_ids.append(c["id"])
        tiles.append({"id": key, "type": "chart", "chart_id": c["id"], "w": w, "h": h})
    dash = save_dashboard(app, principal, {
        "name": _tx("dash_name", lang), "description": _tx("dash_desc", lang), "visibility": "viewer",
        "tiles": tiles,
        "filters": [{"id": "region", "kind": "select", "column": "region", "label": _tx("f_region", lang),
                     "dataset_id": ids["orders"]},
                    {"id": "odate", "kind": "date_range", "column": "order_date", "label": _tx("f_date", lang)}],
    }, ip=ip)
    return {"datasets": ids, "charts": chart_ids, "dashboard_id": dash["id"]}

