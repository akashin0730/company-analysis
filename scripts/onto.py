"""企業データのオントロジー（第1段階）を組み立てる。

今あるデータ（data/u, data/insight, data/watchlist.json）だけから、
「もの」（会社・業種・事業の種類・取り組みテーマ・指標・決算期・書類）と、それらをつなぐ「関係」を書き出す。
新しいデータ取得はしない。外部への通信もしない。

出力（data/onto/）:
  schema.json        辞書: もの・関係・指標・業種の細分類・事業の種類・テーマの定義
  construction.json  建設業（東証33業種 2050、日米）の会社ごとのつながり（画面が読む）
  graph.jsonld       同じ内容を JSON-LD（知識グラフの標準形式）で
  themes.json        テーマ・事業の種類 → 会社の逆引き（画面の一覧ページ用）

使い方: python scripts/onto.py
"""
from __future__ import annotations

import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "onto"
TARGET_SECTORS = ["2050"]  # 第1段階は建設業。仕組みは業種によらない
BASE = "https://akashin0730.github.io/company-analysis/onto#"

FX = {"JPY": 1, "USD": 150, "EUR": 162, "GBP": 190, "CAD": 108, "AUD": 98, "HKD": 19, "CNY": 21, "TWD": 4.7}

# ---------------------------------------------------------------- 辞書
CLASSES = {
    "Company": ("会社", "上場している会社。日本は証券コード、米国はティッカーで識別する。"),
    "Industry": ("業種", "東証33業種と、その下の細分類（建設業ではゼネコン・ハウスメーカーなど）。"),
    "BusinessType": ("事業の種類", "会社をまたいで比べるための共通の言葉（建築・土木・住宅など）。"),
    "Segment": ("事業セグメント", "会社が開示している事業の区分。売上・利益を持つ。"),
    "Theme": ("取り組みテーマ", "DX・脱炭素など、会社が開示の中で触れている取り組み。"),
    "Metric": ("指標", "売上高・ROE・平均年収など。定義・単位・分類を持つ。"),
    "FiscalPeriod": ("決算期", "通期・半期・四半期。終了日で識別する。"),
    "Document": ("書類", "有価証券報告書・10-K など、数字や文章の出典。"),
    "Observation": ("観測値", "ある会社・ある決算期・ある指標の値と、その出典。"),
}
RELATIONS = {
    "inIndustry": ("属する", "Company", "Industry"),
    "broader": ("の一部", "Industry", "Industry"),
    "hasBusiness": ("営む", "Company", "BusinessType"),
    "mainBusiness": ("主力は", "Company", "BusinessType"),
    "hasSegment": ("持つ", "Company", "Segment"),
    "segmentType": ("種類は", "Segment", "BusinessType"),
    "pursues": ("取り組む", "Company", "Theme"),
    "similarTo": ("似ている", "Company", "Company"),
    "observedFor": ("の値", "Observation", "Company"),
    "metric": ("指標は", "Observation", "Metric"),
    "period": ("決算期は", "Observation", "FiscalPeriod"),
    "source": ("出典は", "Observation", "Document"),
}

# 指標: key, 名前, 単位, 分類, 説明
METRICS = [
    ("revenue", "売上高", "通貨", "規模", "日本の銀行は経常収益"),
    ("operating_income", "営業利益", "通貨", "稼ぐ力", "米国の住宅会社は出していないことが多い"),
    ("net_income", "純利益", "通貨", "稼ぐ力", "親会社株主に帰属する当期純利益"),
    ("rev_growth", "売上の伸び（前期比）", "比率", "成長", ""),
    ("rev_cagr3", "売上の伸び（3年平均）", "比率", "成長", "3年前からの年平均成長率"),
    ("op_margin", "営業利益率", "比率", "稼ぐ力", "営業利益 ÷ 売上高"),
    ("pretax_margin", "税引前利益率", "比率", "稼ぐ力", "日米比較の基準"),
    ("net_margin", "純利益率", "比率", "稼ぐ力", ""),
    ("gross_margin", "売上総利益率", "比率", "稼ぐ力", ""),
    ("roe", "ROE", "比率", "稼ぐ力", "純利益 ÷ 自己資本"),
    ("equity_ratio", "自己資本比率", "比率", "安全性", ""),
    ("fcf", "フリーキャッシュフロー", "通貨", "安全性", "営業CF＋投資CF"),
    ("rnd_ratio", "研究開発費の売上比", "比率", "成長", ""),
    ("employees", "従業員数（連結）", "人", "人", ""),
    ("avg_salary", "平均年間給与（単体）", "円", "人", "日本のみ"),
    ("avg_age", "平均年齢（単体）", "年", "人", "日本のみ"),
    ("female_mgr", "女性管理職比率", "比率", "人", "日本のみ"),
]

# 建設業の細分類
SUBS = {
    "gc": ("ゼネコン・総合建設", "建築と土木をまとめて請け負う"),
    "home": ("ハウスメーカー・住宅", "戸建て・分譲住宅を建てて売る"),
    "plant": ("プラント・エンジニアリング", "発電所・化学プラントなどの設計・調達・建設"),
    "mep": ("設備工事（電気・空調・通信）", "建物やインフラの電気・空調・通信の工事"),
    "civil": ("土木・道路・インフラ", "道路・舗装・海洋・電力線・管路などの工事"),
    "special": ("専門工事・その他", "上のどれにも入らない専門工事や新しい業態"),
}
# 米国の SIC → 細分類（自動）
SIC_SUB = {"1520": "home", "1531": "home", "1540": "gc", "1600": "civil", "1623": "civil", "1731": "mep", "1700": "special"}
# 日本の細分類を本文から推定する言葉（数が多いものを採る）
SUB_WORDS = {
    "home": ["戸建", "注文住宅", "分譲住宅", "住宅の", "住宅事業", "ハウス", "賃貸住宅", "建物賃貸"],
    "plant": ["プラント", "エンジニアリング事業", "EPC"],
    "mep": ["電気設備", "空調", "管工事", "電気工事", "通信工事", "衛生", "設備工事", "電気通信", "通信", "ＮＴＴ", "NTT", "ICT"],
    "civil": ["舗装", "道路", "土木", "海洋", "浚渫", "橋梁", "鉄道", "トンネル", "法面", "地盤"],
    "gc": ["総合建設", "建築工事", "建設事業", "建築事業", "土木事業"],
}

# 事業の種類（日本語の言葉, 英語の言葉）
BIZ = {
    "building": ("建築", ["建築", "建設事業"], [r"\bbuilding construction", r"\bcommercial construction", r"\bgeneral contract"]),
    "civil": ("土木・インフラ", ["土木", "舗装", "道路", "トンネル", "橋梁", "ダム"], [r"\bcivil\b", r"\bhighway", r"\bbridges?\b", r"\bpaving", r"\binfrastructure"]),
    "housing": ("住宅", ["戸建", "注文住宅", "分譲住宅", "住宅事業", "賃貸住宅"], [r"\bhomebuild", r"\bsingle-family", r"\bhomes?\b"]),
    "renovation": ("リフォーム", ["リフォーム", "リノベーション"], [r"\bremodel", r"\brenovation"]),
    "realestate": ("不動産開発・賃貸", ["不動産事業", "開発事業", "賃貸事業", "建物賃貸"], [r"\breal estate development", r"\bland development", r"\bleasing"]),
    "mep": ("設備（電気・空調・通信）", ["電気設備", "空調", "管工事", "通信工事", "衛生設備", "電気工事", "ICT", "電話工事"], [r"\belectrical", r"\bmechanical", r"\bhvac\b", r"\bplumbing", r"\btelecommunication"]),
    "energy": ("エネルギー・プラント", ["プラント", "発電", "エネルギー", "再生可能", "太陽光", "エンジニアリング"], [r"\bengineering, procurement", r"\bEPC\b", r"\bpower generation", r"\brenewable", r"\bsolar", r"\blng\b", r"\brefin", r"\bpetrochemical", r"\benergy\b"]),
    "materials": ("建材・資材の製造", ["建材", "セメント", "生コン", "資材の製造", "製造・販売"], [r"\baggregates", r"\basphalt", r"\bmanufactur"]),
    "services": ("設計・コンサル・維持管理", ["設計", "コンサルタント", "維持管理", "点検", "保守"], [r"\bengineering services", r"\bconsulting", r"\bmaintenance"]),
    "finance": ("住宅ローン・金融", ["金融事業", "ローン"], [r"\bmortgage", r"\bfinancial services"]),
    "overseas": ("海外事業", ["海外", "米国", "アジア"], [r"\binternational operations", r"\boutside the united states"]),
}

# 一般的な言葉が多く、1回だけでは決めない種類
BROAD = {"services", "overseas", "realestate", "energy", "materials"}

# 取り組みテーマ
THEMES = {
    "auto": ("自動化施工・ロボット", ["自動化", "ロボット", "自動施工", "自律"], [r"\bautomat", r"\brobot"]),
    "bim": ("BIM・CIM・3次元設計", ["BIM", "CIM", "3次元", "３次元"], [r"\bbim\b", r"\b3d model", r"\bbuilding information model"]),
    "twin": ("デジタルツイン", ["デジタルツイン"], [r"\bdigital twin"]),
    "ai": ("AI 活用", ["AI", "人工知能", "生成AI", "ＡＩ"], [r"\bAI\b", r"\bartificial intelligence", r"\bmachine learning"]),
    "drone": ("ドローン・測量", ["ドローン", "測量"], [r"\bdrones?\b", r"\buav\b"]),
    "iot": ("IoT・センサー", ["IoT", "センサ", "ＩｏＴ"], [r"\biot\b", r"\bsensors?\b", r"\btelematics"]),
    "remote": ("遠隔施工・遠隔管理", ["遠隔"], [r"\bremote(ly)? (monitor|operat|manag)"]),
    "cloud": ("クラウド・データ基盤", ["クラウド", "データ基盤", "データ活用", "基幹システム"], [r"\bcloud", r"\bdata analytics", r"\berp\b"]),
    "datacenter": ("データセンター", ["データセンター"], [r"\bdata cent"]),
    "labor": ("省人化・人手不足対策", ["省人化", "省力化", "人手不足", "担い手", "生産性向上", "働き方改革"], [r"\blabor shortage", r"\bproductivity", r"\bskilled labor"]),
    "decarb": ("脱炭素・ZEB/ZEH", ["脱炭素", "カーボンニュートラル", "ZEB", "ZEH", "CO2", "ＣＯ２", "温室効果ガス"], [r"\bcarbon", r"\bnet[- ]zero", r"\bgreenhouse gas", r"\bemissions"]),
    "digitalsales": ("デジタル営業・オンライン販売", ["オンライン", "Web", "ＷＥＢ", "デジタルマーケティング"], [r"\bdigital marketing", r"\bonline\b", r"\bwebsite"]),
}


def load(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def sentences(text: str) -> list[str]:
    return [s.strip() for s in re.split(r"(?<=[。．])|(?<=\.)\s+", text or "") if len(s.strip()) > 8]


SUB_MAIN = {"home": "housing", "gc": "building", "civil": "civil", "mep": "mep", "plant": "energy"}


def clean_segments(segs: list[dict]) -> list[dict]:
    """同じ数字の重複、他のセグメントの合計（小計）の行を除き、「Other」を「その他」にそろえる。"""
    out, seen = [], set()
    for x in segs:
        key = (x.get("sales"), x.get("profit"))
        if key in seen and key != (None, None):
            continue
        seen.add(key)
        if re.fullmatch(r"(?i)other|all other|その他の事業", x["name"].strip()):
            x = {**x, "name": "その他"}
        x = {**x, "name": re.sub(r"^us-gaap_|Member$", "", x["name"])}
        out.append(x)
    for x in list(out):
        rest = [y.get("sales") or 0 for y in out if y is not x]
        if x.get("sales") and len(rest) >= 2 and abs(x["sales"] - sum(rest)) / abs(x["sales"]) < 0.08:
            out.remove(x)  # 小計
    return out


def finder(ja: list[str], en: list[str]):
    pats = [re.compile(re.escape(w)) for w in ja] + [re.compile(p, 0 if p.startswith(r"\bAI") else re.I) for p in en]

    def count(text: str) -> int:
        return sum(len(p.findall(text)) for p in pats)

    def first(sents: list[str]) -> str | None:
        # 言葉が出てくる所の前後だけを切り出す（長い文でも、どの言葉で判定したか分かるように）
        for s in sents:
            hits = [m for m in (p.search(s) for p in pats) if m]
            if hits:
                m = min(hits, key=lambda x: x.start())
                a, b = max(0, m.start() - 60), min(len(s), m.end() + 90)
                return ("…" if a else "") + s[a:b] + ("…" if b < len(s) else "")
        return None
    return count, first


BIZ_F = {k: finder(j, e) for k, (_, j, e) in BIZ.items()}
THEME_F = {k: finder(j, e) for k, (_, j, e) in THEMES.items()}


def guess_sub(co: dict, business: str, watch: dict) -> tuple[str, str]:
    w = watch.get(co["id"])
    if w in ("home", "plant"):
        return w, "hand"
    if co["market"] == "us":
        return SIC_SUB.get(str(co.get("sic")), "special"), "sic"
    text = (co["name"] + " ") * 3 + business[:1500]
    score = {k: sum(text.count(x) for x in ws) for k, ws in SUB_WORDS.items()}
    if w == "gc":
        return "gc", "hand"
    best = max(score, key=score.get)
    if score[best] == 0:
        return "special", "text"
    # 建築と土木の両方を手広くやるのがゼネコン
    if best == "civil" and score["gc"] and text.count("建築") >= 3:
        best = "gc"
    return best, "text"


def similar(nodes: list[dict]) -> None:
    def vec(n):
        m = n["metrics"]
        size = n.get("_yen")
        return [
            math.log10(size) if size and size > 0 else None,
            m.get("pretax_margin", m.get("op_margin")), m.get("roe"), m.get("equity_ratio"), m.get("rev_cagr3"),
        ]
    W = [1.0, 6.0, 3.0, 2.0, 3.0]
    for n in nodes:
        n["_v"] = vec(n)
    for n in nodes:
        if n["_v"][0] is None:
            n["similar"] = []
            continue
        scored = []
        for o in nodes:
            if o is n or o["_v"][0] is None:
                continue
            d = 0.0
            for a, b, w in zip(n["_v"], o["_v"], W):
                d += w * abs((a if a is not None else 0) - (b if b is not None else 0)) if (a is None) == (b is None) else w * 0.15
            if o["sub"] != n["sub"]:
                d += 2.0
            bt = set(n["business"]), set(o["business"])
            if bt[0] | bt[1]:
                d += 1.0 * (1 - len(bt[0] & bt[1]) / len(bt[0] | bt[1]))
            scored.append((d, o))
        scored.sort(key=lambda x: x[0])
        same = [o for _, o in scored if o["market"] == n["market"]][:5]
        cross = [o for _, o in scored if o["market"] != n["market"]][:3]
        n["similar"] = [{"id": o["id"], "name": o["name"], "market": o["market"], "cross": o["market"] != n["market"]} for o in same + cross]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    U = load(DATA / "u" / "companies.json")
    sector_names = U["sectors"]
    watch = {c["id"]: c["sector"] for c in load(DATA / "watchlist.json")["companies"]}

    schema = {
        "updated": U.get("updated"),
        "about": "企業データのオントロジー（第1段階）。もの（classes）と関係（relations）、指標・業種・事業の種類・テーマの定義。",
        "base": BASE,
        "classes": {k: {"label": l, "comment": c} for k, (l, c) in CLASSES.items()},
        "relations": {k: {"label": l, "from": a, "to": b} for k, (l, a, b) in RELATIONS.items()},
        "metrics": [{"id": k, "label": l, "unit": u, "group": g, "note": n} for k, l, u, g, n in METRICS],
        "industries": [{"id": k, "label": v} for k, v in sector_names.items()]
        + [{"id": f"2050.{k}", "label": l, "comment": c, "broader": "2050"} for k, (l, c) in SUBS.items()],
        "business_types": [{"id": k, "label": l, "words": j + [re.sub(r"\\b|\\", "", p) for p in e]} for k, (l, j, e) in BIZ.items()],
        "themes": [{"id": k, "label": l, "words": j + [re.sub(r"\\b|\\", "", p) for p in e]} for k, (l, j, e) in THEMES.items()],
        "notes": [
            "細分類: 重点38社のハウスメーカー・プラントは手で決めた分類、米国は SEC の業種コード（SIC）、日本は事業の内容の言葉から自動で推定。",
            "事業セグメント: 年次報告書の XBRL（日本は有報、米国は 10-K）からセグメントごとの売上（内部取引を含む）と利益を自動で取り出す。取れない会社（単一セグメントなど）は特徴カードの手書き。売上が最大のセグメントの種類を『主力』とする（地域別のセグメントなどで決まらないときは細分類から推定）。",
            "事業の種類とテーマ: 年次報告書の『事業の内容』と DX に触れた文に、決まった言葉が何回出てくるかで判定（一般的な言葉の種類は2回以上、ほかは1回以上）。根拠の文を残す。",
            "似ている会社: 売上規模（対数）・税引前利益率・ROE・自己資本比率・売上の伸び・細分類・事業の種類の重なりの近さ。",
        ],
    }

    nodes, secs = [], {}
    for co in U["companies"]:
        if co["sector"] not in TARGET_SECTORS:
            continue
        cid = co["id"]
        sec = secs.setdefault(co["sector"], load(DATA / "u" / "sector" / f"{co['sector']}.json"))
        t = load(DATA / "u" / "text" / f"{cid}.json") or {}
        ins = load(DATA / "insight" / f"{cid}.json") or {}
        view = load(DATA / "u" / "view" / f"{cid}.json") or {}
        business = t.get("business") or ""
        dx = t.get("dx") or []
        ins_dx = [f"{p.get('title', '')}。{p.get('detail', '')}" for p in (ins.get("dx") or {}).get("points", [])]
        bsents = sentences(business)

        sub, basis = guess_sub(co, business, watch)
        biz = []
        for k, (count, first) in BIZ_F.items():
            n = count(business)
            if n >= (2 if k in BROAD else 1):
                biz.append({"id": k, "n": n, "quote": first(bsents)})
        biz.sort(key=lambda x: -x["n"])

        segs, seg_period, seg_src = [], None, None
        auto = load(DATA / "u" / "seg" / f"{cid}.json") or {}
        if auto.get("items"):
            # 年次報告書の XBRL から自動で取ったもの（内部取引を含むセグメント売上）
            cur = auto.get("currency") or "JPY"
            div, unit = (1e8, "億円") if cur == "JPY" else (1e6, f"百万{cur}")
            r = lambda x: None if x is None else round(x / div)  # noqa: E731
            segs = [{"name": it["name"], "sales": r(it.get("sales")), "profit": r(it.get("profit")), "unit": unit} for it in auto["items"]]
            seg_period = f"{auto.get('period_end', '')[:7]} 期末・{auto.get('profit_label', '利益')}"
            seg_src = {"by": "xbrl", "doc": auto.get("doc"), "url": auto.get("url"), "filed": auto.get("filed")}
        elif (ins.get("segments") or {}).get("items"):
            sg = ins["segments"]
            segs = [{"name": it["name"], "sales": it.get("sales"), "profit": it.get("profit"), "unit": sg.get("unit")} for it in sg["items"]]
            seg_period = f"{sg.get('period', '')}・{sg.get('profit_label') or '利益'}"
            seg_src = {"by": "card"}
        segs = clean_segments(segs)
        for sg_ in segs:
            sg_["types"] = [k for k, (count, _) in BIZ_F.items() if count(sg_["name"])]
        # 売上がいちばん大きいセグメントの種類を「主力」とする
        top = max(segs, key=lambda x: x.get("sales") or 0) if segs else None
        main_types = set(top["types"]) if top else set()
        main_by = "segment" if main_types else None
        total = sum(max(0, x.get("sales") or 0) for x in segs)
        for sg_ in segs:
            sg_["share"] = round((sg_.get("sales") or 0) / total, 3) if total else None
        for s in segs:  # セグメントの種類は「営む」にも足す
            for k in s["types"]:
                if not any(b["id"] == k for b in biz):
                    biz.append({"id": k, "n": 0, "quote": f"事業セグメント「{s['name']}」"})
        if not main_types and biz:
            # セグメントから決まらない（地域別のセグメント、単一セグメントなど）ときは細分類から推定
            guess = SUB_MAIN.get(sub)
            main_types = {guess} if guess and any(b["id"] == guess for b in biz) else {biz[0]["id"]} if biz[0]["n"] >= 3 else set()
            main_by = "guess" if main_types else None
        for b in biz:
            b["main"] = b["id"] in main_types
        biz.sort(key=lambda x: (not x["main"], -x["n"]))

        themes = []
        pool = ins_dx + dx + bsents
        for k, (count, first) in THEME_F.items():
            n = sum(count(s) for s in ins_dx + dx) + count(business)
            if n >= 1:
                themes.append({"id": k, "n": n, "quote": first(pool), "by": "card" if first(ins_dx) else "text"})
        themes.sort(key=lambda x: -x["n"])

        m = next((x for x in (sec or {}).get("companies", []) if x["id"] == cid), {})
        metrics = {k: m.get(k) for k, *_ in METRICS if m.get(k) is not None}
        src = view.get("sources") or {}
        if isinstance(src, list):
            src = src[0] if src else {}
        node = {
            "id": cid, "name": (view.get("name_en") if co["market"] == "us" else None) or view.get("name") or co["name"], "name_en": view.get("name_en"), "market": co["market"],
            "code": co.get("code") or co.get("ticker"), "sector": co["sector"], "sub": sub, "sub_basis": basis,
            "watch": cid in watch, "currency": m.get("currency"), "fy_end": m.get("fy_end"),
            "business": [b["id"] for b in biz], "business_ev": biz, "segments": segs, "segment_period": seg_period, "segment_src": seg_src,
            "main_business": sorted(main_types), "main_by": main_by,
            "themes": themes, "metrics": metrics,
            "doc": {"desc": t.get("desc") or src.get("desc"), "url": t.get("url") or src.get("url"), "filed": t.get("filed") or src.get("filed")},
        }
        node["_yen"] = (m.get("revenue") or 0) * FX.get(m.get("currency"), 150) or None
        nodes.append(node)

    similar(nodes)
    for n in nodes:
        n.pop("_v", None)
        n.pop("_yen", None)

    # 逆引き: 事業の種類・テーマ・細分類 → 会社
    rev = {"business": {k: [] for k in BIZ}, "main": {k: [] for k in BIZ}, "themes": {k: [] for k in THEMES}, "subs": {k: [] for k in SUBS}}
    for n in nodes:
        rev["subs"][n["sub"]].append(n["id"])
        for b in n["business"]:
            rev["business"][b].append(n["id"])
        for b in n["main_business"]:
            rev["main"][b].append(n["id"])
        for t in n["themes"]:
            rev["themes"][t["id"]].append(n["id"])

    construction = {"updated": U.get("updated"), "sector": "2050", "subs": {k: v[0] for k, v in SUBS.items()},
                    "business_types": {k: v[0] for k, v in BIZ.items()}, "themes": {k: v[0] for k, v in THEMES.items()},
                    "companies": nodes}
    dump(OUT / "schema.json", schema)
    dump(OUT / "construction.json", construction, compact=True)
    dump(OUT / "themes.json", {"updated": U.get("updated"), **rev}, compact=True)
    dump(OUT / "graph.jsonld", jsonld(schema, nodes), compact=True)
    print(f"建設業 {len(nodes)}社: " + ", ".join(f"{SUBS[k][0]} {len(v)}" for k, v in rev["subs"].items()))


def jsonld(schema: dict, nodes: list[dict]) -> dict:
    g = []
    for k, c in schema["classes"].items():
        g.append({"@id": f"onto:{k}", "@type": "rdfs:Class", "rdfs:label": c["label"], "rdfs:comment": c["comment"]})
    for k, r in schema["relations"].items():
        g.append({"@id": f"onto:{k}", "@type": "rdf:Property", "rdfs:label": r["label"],
                  "rdfs:domain": {"@id": f"onto:{r['from']}"}, "rdfs:range": {"@id": f"onto:{r['to']}"}})
    for i in schema["industries"]:
        d = {"@id": f"ind:{i['id']}", "@type": "onto:Industry", "rdfs:label": i["label"]}
        if i.get("broader"):
            d["onto:broader"] = {"@id": f"ind:{i['broader']}"}
        g.append(d)
    for b in schema["business_types"]:
        g.append({"@id": f"biz:{b['id']}", "@type": "onto:BusinessType", "rdfs:label": b["label"]})
    for t in schema["themes"]:
        g.append({"@id": f"theme:{t['id']}", "@type": "onto:Theme", "rdfs:label": t["label"]})
    for m in schema["metrics"]:
        g.append({"@id": f"metric:{m['id']}", "@type": "onto:Metric", "rdfs:label": m["label"], "onto:unit": m["unit"], "onto:group": m["group"]})
    for n in nodes:
        co = {"@id": f"co:{n['id']}", "@type": "onto:Company", "rdfs:label": n["name"], "onto:market": n["market"], "onto:code": n["code"],
              "onto:inIndustry": [{"@id": f"ind:{n['sector']}"}, {"@id": f"ind:{n['sector']}.{n['sub']}"}],
              "onto:hasBusiness": [{"@id": f"biz:{b}"} for b in n["business"]],
              "onto:mainBusiness": [{"@id": f"biz:{b}"} for b in n["main_business"]],
              "onto:pursues": [{"@id": f"theme:{t['id']}"} for t in n["themes"]],
              "onto:similarTo": [{"@id": f"co:{s['id']}"} for s in n["similar"]]}
        if n["segments"]:
            co["onto:hasSegment"] = [{"@id": f"co:{n['id']}/seg/{i}", "@type": "onto:Segment", "rdfs:label": s["name"],
                                      "onto:sales": s["sales"], "onto:profit": s["profit"], "onto:unit": s["unit"], "onto:share": s.get("share"),
                                      "onto:segmentType": [{"@id": f"biz:{t}"} for t in s["types"]]} for i, s in enumerate(n["segments"])]
        g.append(co)
        doc = None
        if n["doc"].get("url"):
            doc = f"doc:{n['id']}/{n['fy_end'] or 'latest'}"
            g.append({"@id": doc, "@type": "onto:Document", "rdfs:label": n["doc"].get("desc"), "onto:url": n["doc"]["url"], "onto:filed": n["doc"].get("filed")})
        if n["fy_end"]:
            per = f"period:{n['id']}/{n['fy_end']}"
            g.append({"@id": per, "@type": "onto:FiscalPeriod", "onto:end": n["fy_end"], "onto:kind": "通期"})
            for k, v in n["metrics"].items():
                o = {"@id": f"obs:{n['id']}/{n['fy_end']}/{k}", "@type": "onto:Observation", "onto:observedFor": {"@id": f"co:{n['id']}"},
                     "onto:metric": {"@id": f"metric:{k}"}, "onto:period": {"@id": per}, "onto:value": v}
                if doc:
                    o["onto:source"] = {"@id": doc}
                g.append(o)
    return {"@context": {"onto": BASE, "co": BASE + "co/", "ind": BASE + "ind/", "biz": BASE + "biz/", "theme": BASE + "theme/",
                         "metric": BASE + "metric/", "period": BASE + "period/", "obs": BASE + "obs/", "doc": BASE + "doc/",
                         "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdfs": "http://www.w3.org/2000/01/rdf-schema#"},
            "@graph": g}


def dump(p: Path, obj, compact: bool = False) -> None:
    p.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) if compact else json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
