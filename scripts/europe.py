#!/usr/bin/env python3
"""欧州の上場企業（ESEF の年次報告書を出している会社）を集める。

    python scripts/europe.py --minutes 60   # まだ読んでいない年次報告書を、時間まで読む → data/u/eu_state.json → 画面用ファイル
    python scripts/europe.py --build        # 画面用ファイル（data/u/eu.json）だけ作り直す（通信なし）

決算は XBRL International の filings.xbrl.org（無料、キー不要）から。robots.txt の Crawl-delay（2秒）を守り、
一覧は索引ファイル（/indexes/）を使う。1社の JSON は数MB あるので、要る数字だけ抜き出して残し、読んだ書類は読み直さない。
ウクライナは上場していない会社まで大量に入っているため除く。ドイツなど、この一覧に書類が無い国もある。
株価は、自動で取ってよい無料の情報源が見つからないため使わず、時価総額は決算から推定する（estimate）。
  data/u/eu_state.json  読んだ書類と、抜き出した数字（元の通貨、1単位）
  data/u/eu.json        画面用の一覧（1社1行）。金額は百万・元の通貨
ID は EU_＋LEI（取引主体識別子）。日米の順位・業種の中央値・つながり・未来予測には混ぜない。
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import html
import http.client
import json
import re
import math
import statistics
import sys
import time
import unicodedata
import urllib.parse
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import europe_names as N  # noqa: E402
import fetch as F  # noqa: E402
import onto as O  # noqa: E402

U = F.DATA / "u"
STATE = U / "eu_state.json"
log = F.log
BASE = "https://filings.xbrl.org"
UA = {"User-Agent": "xbrl-index-reader/1.0", "Accept-Encoding": "gzip"}
WAIT = 2.5       # robots.txt の Crawl-delay は2秒
SKIP = {"UA"}
LATE = {"DK"}     # デンマークは上場していない会社の書類が多いので後に回す
STATE_V = 1      # 抜き出し方を変えて全社を読み直すときに上げる

# 項目 → 使うタグ（先にあるものを優先）
FLOW = {"rev": ["Revenue", "RevenueFromContractsWithCustomers", "RevenueAndOperatingIncome", "RevenueFromSaleOfGoods", "RevenueFromRenderingOfServices", "RevenueFromInterest", "InterestRevenueCalculatedUsingEffectiveInterestMethod", "InsuranceRevenue"],
        "op": ["ProfitLossFromOperatingActivities"], "pt": ["ProfitLossBeforeTax"], "ni": ["ProfitLossAttributableToOwnersOfParent", "ProfitLoss"], "ocf": ["CashFlowsFromUsedInOperatingActivities"],
        "div": ["DividendsPaidToEquityHoldersOfParentClassifiedAsFinancingActivities", "DividendsPaidClassifiedAsFinancingActivities"], "eps": ["BasicEarningsLossPerShare", "BasicAndDilutedEarningsLossPerShare", "BasicEarningsLossPerShareFromContinuingOperations", "DilutedEarningsLossPerShare", "DilutedEarningsLossPerShareFromContinuingOperations"]}
STOCK = {"eq": ["EquityAttributableToOwnersOfParent", "Equity"], "ta": ["Assets", "EquityAndLiabilities"], "cash": ["CashAndCashEquivalents"]}
ABOUT = ["DescriptionOfNatureOfEntitysOperationsAndPrincipalActivities"]
CORE = {"concept", "entity", "period", "unit", "language"}


NET: dict = {"con": None, "n": 0, "sec": 0.0, "mb": 0.0, "retry": 0}


def get(url: str, tries: int = 6) -> bytes:
    """1本の接続を使い回して順に取る（つなぎ直すたびに待たされ、相手の負担にもなるため）。"""
    path = url[len(BASE):]
    for i in range(tries):
        time.sleep(WAIT)
        t = time.time()
        try:
            NET["con"] = NET["con"] or http.client.HTTPSConnection(BASE.split("//")[1], timeout=90)
            NET["con"].request("GET", path, headers=UA)
            r = NET["con"].getresponse()
            b = r.read()
            if r.status == 200:
                NET["n"] += 1
                NET["sec"] += time.time() - t
                NET["mb"] += len(b) / 1e6
                return gzip.decompress(b) if r.headers.get("Content-Encoding") == "gzip" else b
            err: Exception = RuntimeError(f"HTTP {r.status}")
            if r.status in (403, 404, 410):
                raise FileNotFoundError(f"{err} {path[-60:]}")
        except FileNotFoundError:
            raise
        except Exception as e:  # noqa: BLE001
            err = e
        if NET["con"]:
            NET["con"].close()
        NET["con"] = None
        NET["retry"] += 1
        time.sleep(8 * (i + 1))
    raise err


def extract(doc: dict) -> dict:
    """報告書1つから、グループ全体（内訳の軸が付いていない）の数字を決算日ごとに抜き出す。"""
    flow, stock, about = defaultdict(dict), defaultdict(dict), ""
    cur = Counter()
    for f in doc.get("facts", {}).values():
        d = f.get("dimensions") or {}
        if set(d) - CORE or not str(d.get("concept", "")).startswith("ifrs-full:"):
            continue
        c, per, unit, v = d["concept"][10:], d.get("period", ""), d.get("unit", ""), f.get("value")
        if c in ABOUT and v:
            t = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", v))).strip()
            if len(t) > len(about) or d.get("language") == "en":
                about = t[:400]
        m = re.match(r"iso4217:([A-Z]{3})(/xbrli:shares)?$", unit)
        if not m or v in (None, ""):
            continue
        try:
            x = float(v)
        except ValueError:
            continue
        ds = [dt.date.fromisoformat(p[:10]) - dt.timedelta(days=1 if p[10:] in ("", "T00:00:00") else 0) for p in per.split("/")]
        if len(ds) == 2 and 340 <= (ds[1] - ds[0]).days <= 380:
            for k, tags in FLOW.items():
                if c in tags and (k == "eps") == bool(m[2]):
                    flow[ds[1].isoformat()].setdefault(k, {})[tags.index(c)] = x
                    if k != "eps":
                        cur[m[1]] += 1
        elif len(ds) == 1:
            for k, tags in STOCK.items():
                if c in tags:
                    stock[ds[0].isoformat()].setdefault(k, {})[tags.index(c)] = x
    if not flow:
        return {}
    out = []
    for end in sorted(flow, reverse=True)[:3]:
        near = [e for e in stock if abs((dt.date.fromisoformat(e) - dt.date.fromisoformat(end)).days) <= 7]
        r = {k: v[min(v)] for src in [flow[end], *(stock[e] for e in near[:1])] for k, v in src.items()}
        out.append({"end": end, **r})
    return {"cur": cur.most_common(1)[0][0] if cur else None, "rows": out, "about": about}


def net() -> str:
    return f"取得 {NET['n']} 件 {NET['mb']:.0f}MB・1件平均 {NET['sec'] / max(1, NET['n']):.1f}秒・やり直し {NET['retry']} 回"


def index() -> dict[str, dict]:
    """LEI → {name, country, files: [(期末, json の場所)] 新しい順}"""
    y, cos = dt.date.today().year, {}
    for yy in (y, y - 1, y - 2):
        d = json.loads(get(f"{BASE}/indexes/filings-{yy}.json"))
        names = {e["attributes"]["identifier"]: e["attributes"]["name"] for e in d.get("included", [])}
        for f in d["data"]:
            a = f["attributes"]
            lei = a["fxo_id"][:20]
            if a["country"] in SKIP or not a["json_url"]:
                continue
            c = cos.setdefault(lei, {"name": names.get(lei, ""), "country": a["country"], "files": []})
            c["files"].append((a["period_end"], a["error_count"], a["json_url"]))
    for c in cos.values():
        c["files"].sort(key=lambda x: (x[0], -x[1]), reverse=True)
    return cos


def collect(minutes: float):
    st = F.read_json(STATE, None) or {"v": STATE_V, "cos": {}}
    if st.get("v") != STATE_V:
        st = {"v": STATE_V, "cos": {}}
    t0, cos, n, bad = time.time(), index(), 0, Counter()
    todo = [(lei, c) for lei, c in cos.items() if (st["cos"].get(lei) or {}).get("seen") != c["files"][0][2]]
    # 建設の大手 → ほかの大手（手書きの表にある会社）→ まだ一度も読んでいない会社 → 新しい報告書が出た会社の順
    order = lambda x: (0 if h[0] == "2050" else 1) if (h := N.lookup(x[1]["name"])) else 2  # noqa: E731
    todo.sort(key=lambda x: (order(x), x[0] in st["cos"], x[1]["country"] in LATE))
    log(f"[欧州] 一覧 {len(cos)} 社、これから読む {len(todo)} 社")
    for lei, c in todo:
        if time.time() - t0 > minutes * 60:
            break
        got = {}
        ends = []
        # 四半期の報告書だけを読んで終わらないよう、1年分の数字が見つかるまで3つまでさかのぼる
        for end, _, url in c["files"]:
            if end in ends:
                continue
            if len(ends) == 3:
                break
            ends.append(end)
            try:
                got = extract(json.loads(get(BASE + urllib.parse.quote(url))))
            except Exception as e:  # noqa: BLE001
                bad[type(e).__name__] += 1
                got = {}
            if got:
                got["url"] = url
                break
        old = st["cos"].get(lei) or {}
        st["cos"][lei] = {"name": c["name"], "country": c["country"], "seen": c["files"][0][2], **(got or {k: old[k] for k in ("cur", "rows", "about", "url") if k in old})}
        n += 1
        if n % 50 == 0:
            F.write_json(STATE, st, compact=True)
            log(f"[欧州] {n} 社読んだ（{(time.time() - t0) / 60:.0f}分）、失敗 {dict(bad)}、{net()}")
    F.write_json(STATE, st, compact=True)
    log(f"[欧州] 今回 {n} 社、残り {len(todo) - n} 社、数字あり {sum('rows' in c for c in st['cos'].values())} 社、失敗 {dict(bad)}、{net()}")


# ============================================================== 業種（手書きの表に無い会社）

# 会社名と事業の説明の言葉 → 東証33業種。上から順に見る。英語のほか、仏・西・伊・北欧などの言葉も少し
WORDS = [(s, re.compile(p, re.I)) for s, p in [
    ("7150", r"insurance|reinsur|assurance|assicura|seguros|forsikring|försäkring|vakuut|biztosít|osiguranj|zavarovaln|tryggingar"),
    ("7050", r"\bbank|banca\b|banco\b|banque|\bbanka|bankas|sparekass|sparbank|säästöpankki|pankki|τραπεζα"),
    ("7100", r"asset management|fund manag|wealth management|private equity|venture capital|investment (trust|fund|manag|compan)|brokerage|securities trading|stock exchange|kapitalforvaltning"),
    ("8050", r"real estate|propert(y|ies)|\breit\b|\bsiic\b|socimi|fastighet|immobili|immofinan|foncier|kiinteist|ejendom|eiendom|ingatlan|fasteign|estates?\b|inmobiliari|ακινητ|shopping cent|office buildings"),
    ("3250", r"pharma|biotech|therapeut|drug (develop|discover)|vaccine|medicin(es|al products)|biopharma|oncolog|clinical[- ]stage|gyógyszer|lääke|läkemedel|\bfarma"),
    ("3750", r"medical (device|technolog|equipment)|medtech|diagnostic|hearing aid|implant|ophthalm|measur(ing|ement) (instrument|technolog)|optical instrument|surgical"),
    ("5150", r"airline|\bairways|aviation|αεροπορ"), ("5100", r"shipping|tankers?\b|vessels?\b|ferry|ferries|maritime|bulk carrier|offshore support|rederi"),
    ("5200", r"airport|\bports?\b|terminal operat|aeroport|lufthavn|luka |λιμενο|\bsadam|storage tank"),
    ("5050", r"logisti|freight|transport(?!ation equip)|railway|\bbus(es)?\b|parcel|postal|courier|haulage"),
    ("2050", r"construct(ion|or)|civil engineering|house ?build|homebuild|building contract|\bbygg|entrepren|constru(c|ct)|costruzion|κατασκευ|rakentam|infrastructure projects|installation services|engineering consult"),
    ("4050", r"electricity|power generat|renewable energ|solar (power|park|energ)|wind (farm|power|park)|gas distribut|energy (generat|suppl|produc)|water (suppl|utilit)|hydropower|\bkraft|ενεργεια|υδρευσ|utilit(y|ies)|energia"),
    ("1050", r"\bmin(e|es|ing|erals?)\b|gold|copper|exploration|oil (and|&) gas|petrole|drilling|lithium|resources\b|seismic|metals plc"),
    ("0050", r"salmon|aquacultur|\bfish(ing|eries)|seafood|plantation|palm oil|agricultur|farm(ing|land)"),
    ("5250", r"software|telecom|\bIT\b|information technolog|digital|internet|online (platform|market|gaming)|video ?game|gaming|broadcast|television|publish|media\b|newspaper|cloud|cyber|\bSaaS|data (cent|analy)|mobile (network|oper)|broadband|fibre network|streaming|game develop|πληροφορικ"),
    ("3650", r"semiconduct|electronic|electrical (equip|compon)|batter(y|ies)|sensors?|lighting|\bLED\b|microchip|power supplies|antenna|cable systems"),
    ("3700", r"automotive|vehicles?\b|aerospace|defen[cs]e|aircraft|shipbuild|shipyard|\byachts?|motorcycl|caravan|auto parts"),
    ("3050", r"food|beverage|brew|wine|spirits|dairy|bakery|confection|meat|tobacco|sugar|coffee|nutrition|mlek|drinks|vinařs|distill|champagne|bodegas"),
    ("3100", r"textile|apparel|clothing|fashion|garment|footwear|shoes"), ("3150", r"\bpaper|packaging|pulp|cardboard|forest|cork\b|tissue"),
    ("3350", r"rubber|\btyres?|\btires?"), ("3300", r"refin(ery|ing)|fuel(s)? (distribut|retail)|lubricant"),
    ("3200", r"chemical|cosmetic|fertili[sz]er|plastics?\b|coatings|\bpaints?\b|adhesive|fragrance|personal care|polymer|πλαστικ"),
    ("3400", r"cement|\bglass|bricks?\b|ceramic|aggregates|concrete|building materials|insulation|marble|refractor|tiles?\b"),
    ("3500", r"alumin|copper product|cables?\b|non-ferrous|αλουμιν"), ("3450", r"\bsteel|iron ore|χαλυβ|σιδηρ|stainless"),
    ("3550", r"metal (product|component|work)|fasten|hardware|doors|locks|springs|castings|forging"),
    ("3600", r"machine|industrial equipment|pumps?\b|valves?|compress|hvac|ventilation|heat pump|robot|lifting|cranes?|tools\b|engineering (group|company)|automation|hydraulic|heating"),
    ("6100", r"retail|\bstores?\b|supermarket|e-commerce|online (shop|store|retail)|restaurants?|pharmac(y|ies)|car dealer|shops\b"),
    ("6050", r"wholesale|distribut(or|ion)|trading (company|group)|import(er|s)|\btrade\b"),
    ("3800", r"furniture|toys?\b|sport(s|ing) (goods|equipment)|jewel|luxury|printing|crystal|\bboats"),
    ("9050", r"hotel|leisure|hospital|health ?care|care (homes|services)|staffing|recruit|consult|security services|cleaning|facility|education|school|travel|tourism|casino|betting|gambling|football|waste|recycling|marketing|advertis|event|laborator|testing|services"),
    ("7200", r"leasing|credit|consumer finance|lending|payment|factoring|\bfinance|debt|investment|holding company|invest\b"),
]]


def sector_of(name: str, about: str) -> str | None:
    """名前の言葉 → 事業の説明の、早く出てくる言葉。"""
    for s, p in WORDS:
        if p.search(name) and s not in ("9050", "7200", "6050"):
            return s
    hits = [(m.start(), i, s) for i, (s, p) in enumerate(WORDS) if (m := p.search(about))]
    if hits:
        first = min(h[0] for h in hits)
        return min((h for h in hits if h[0] <= first + 60), key=lambda h: h[1])[2]
    return next((s for s, p in WORDS if p.search(name)), None)


# ============================================================== 時価総額の推定

BIG = 1e5           # 倍率を取る「大手」は純資産1,000億円以上（百万円）
ASSETS = {"8050"}   # 不動産は、国際会計基準では土地・建物を時価で載せる会社が多いので、純資産をそのまま値段とみる


def multiples() -> tuple[dict, dict]:
    """業種 → PER・PBR。同業の日本の大手と米国の大手の、それぞれの中央値の間（幾何平均）。日本に大手が3社無ければ米国だけ。"""
    ma, fx = F.read_json(U / "ma.json", {}), F.read_json(F.DATA / "fx.json", {})["jpy"]
    f, box = {k: i for i, k in enumerate(ma["fields"])}, defaultdict(list)
    for r in ma["companies"]:
        cap, eq, ni = (r[f[k]] or 0 for k in ("cap", "eq", "ni"))
        if cap > 0 and eq * fx.get(r[f["cur"]], 0) >= BIG:
            box["pbr", r[f["sec"]], r[0][:2]].append(cap / eq)
            if ni > 0:
                box["per", r[f["sec"]], r[0][:2]].append(cap / ni)
    out = {"per": {}, "pbr": {}}
    for kind, d in out.items():
        for s in {k[1] for k in box}:
            med = [statistics.median(box[kind, s, m]) for m in ("JP", "US") if len(box[kind, s, m]) >= 3]
            if med:
                d[s] = round(math.exp(sum(map(math.log, med)) / len(med)), 2)
    return out["per"], out["pbr"]


def estimate(sec: str, eq: float, ni: float, rev: float | None, ta: float | None, per: dict, pbr: dict, pt: float | None = None) -> tuple:
    """(時価総額の推定, 計算のしかた, 倍率)。黒字なら純利益×PER。利益がたまたま大きい・小さい年に暴れないよう、純資産×PBR の半分〜4倍に収める。
    純利益が税引前利益より大きい年は、事業の売却益などが入っているので、税引前利益の75%をふだんの純利益とみなす（one）。"""
    one = pt is not None and 0 < pt < ni and sec not in ASSETS
    ni = pt * 0.75 if one else ni
    if eq <= 0:
        return (ni * per[sec], "per", per[sec]) if ni > 0 and sec in per else (None, None, None)
    if sec in ASSETS or (sec in ("7100", "7200") and ta and eq / ta > 0.6 and abs(rev or 0) < ta * 0.2):
        return eq, "nav", 1
    if sec not in per or sec not in pbr:
        return None, None, None
    base = eq * pbr[sec]
    if ni <= 0:
        return base / 2, "loss", pbr[sec]
    x = ni * per[sec]
    return (base / 2, "low", pbr[sec]) if x < base / 2 else (base * 4, "high", pbr[sec]) if x > base * 4 else (x, "one" if one else "per", per[sec])


# ============================================================== 画面用

FIELDS = ["lei", "name", "full", "ja", "ctry", "sec", "biz", "cur", "end", "rev", "op", "pt", "ni", "eq", "ta", "cash", "ocf", "div", "prev", "cap", "how", "mult", "us", "url", "eps"]
OLD_DAYS = 913      # 決算が2年半以上前の会社は出さない（unlisted.py と同じ）
MIN_SIZE = 5e9      # 売上も総資産も50億円に満たない会社は出さない
SMALL = {"of", "and", "the", "de", "du", "des", "et", "la", "le", "di", "e", "y", "for", "i", "og", "da", "do", "a"}


def short(full: str) -> str:
    """AAK AB (PUBL) → AAK。全部大文字の長い言葉は、先頭だけ大文字にする。"""
    s = re.sub(r"\"|“|”|«|»|\(publ ?\.?\)|\( ?publ ?\)", "", full, flags=re.I).strip()
    tail = re.compile(r"[\s,\-–]+(public limited company|p\.? ?l\.? ?c\.?|limited|ltd\.?|inc\.?|a/s|asa|as|aktiebolag|ab|oyj|abp|s\.? ?a\.?|s\.? ?e\.?|n\.? ?v\.?|s\. ?p\. ?a\.?|spa|ag|aktiengesellschaft|hf\.?|d\.? ?d\.?.*|nyrt\.?|nyilvánosan .*|sgps|s\.g\.p\.s\.?|societe anonyme|sociedad anonima|societa' per azioni.*|in forma abbreviata.*|in breve.*|o in forma.*|α\.?ε\.?|ανωνυμ.*|holdings?|group)$", re.I)
    for _ in range(5):
        t = tail.sub("", s).strip(" ,.-–")
        if t == s or len(t) < 2:
            break
        s = t
    ws = s.split()
    return " ".join(w if not w.isupper() or len(re.sub(r"\W", "", w)) <= 3 and w.lower() not in SMALL else w.lower() if i and w.lower() in SMALL else "-".join(x.capitalize() for x in w.split("-")) for i, w in enumerate(ws))


def links(rows: list) -> list:
    """日本の上場企業の有報（data/u/rel/）から、欧州の会社との持ち株。英語名は「Holdings Limited」のような法人の形まで同じものだけ（同名の別会社があるため）。[持っている側の ID, 持たれている側の ID, 割合]"""
    kana = lambda s: re.sub(r"[\s・･.,]|(エス・?エー|エスイー|ピーエルシー|エヌ・?ブイ|アーゲー|エイ・?ジー)$", "", unicodedata.normalize("NFKC", s).split("(")[0])  # noqa: E731
    legal = lambda s: re.sub(r"\W+", " ", re.sub(r"public limited company|p\.l\.c\.?", "plc", s.lower())).strip()  # noqa: E731
    by = {}
    for r in rows:
        for n in [r[2], *(r[3] or [])]:
            k = legal(n) if re.match(r"[A-Za-z]", n) else kana(n)
            if len(k) >= 4:
                by.setdefault(k, r[0])
    out = {}
    for p in sorted((U / "rel").glob("JP_*.json")):
        d = F.read_json(p, {}) or {}
        for h in [*(d.get("shareholders") or []), *(d.get("affiliates") or [])]:
            name = unicodedata.normalize("NFKC", h.get("name") or "").split("(常任")[0]
            if re.search(r"\((株|有)\)", name):  # 「アドテック㈱」のような日本の会社。読みが同じ欧州の会社と取り違えない
                continue
            code = by.get(legal(name)) if re.match(r"[A-Za-z]", name) else by.get(kana(name))
            x = h.get("ratio") or (h.get("vote") or 0) / 100
            if code and 0.01 <= x <= 1:
                pair = ("EU_" + code, p.stem) if "ratio" in h or h.get("kind") in ("parent", "other_related") else (p.stem, "EU_" + code)
                out[pair] = max(out.get(pair, 0), round(x, 4))
    return [[*k, v] for k, v in out.items()]


def build():
    st, fx, today = F.read_json(STATE, None), F.read_json(F.DATA / "fx.json", {})["jpy"], dt.date.today()
    per, pbr = multiples()
    rows, why, nosec, how = [], Counter(), [], Counter()
    mil = lambda x: None if x is None else round(x / 1e6, 2)  # noqa: E731
    for lei, c in st["cos"].items():
        full, rs, cur = c["name"], c.get("rows") or [], c.get("cur")
        n, hand = N.norm(full), N.lookup(full)
        if not rs or not cur:
            why["1年分の決算を読めない"] += 1
            continue
        if N.ABROAD.search(full) or N.ABROAD.search(n):
            why["欧州の外の会社・米国側に株価がある会社"] += 1
            continue
        r, p = rs[0], rs[1] if len(rs) > 1 else {}
        if N.private(full) or not (hand or any(x.get("eps") for x in rs)):
            why["上場していない（1株利益の記載が無い）"] += 1
            continue
        if (today - dt.date.fromisoformat(r["end"])).days > OLD_DAYS:
            why["決算が古い"] += 1
            continue
        if cur not in fx or r.get("ni") is None or r.get("eq") is None:
            why["純利益・純資産か、通貨の換算が無い"] += 1
            continue
        if max(r.get("rev") or 0, r.get("ta") or 0) * fx[cur] < MIN_SIZE:
            why["売上も総資産も50億円未満"] += 1
            continue
        sec = hand[0] if hand else sector_of(full, c.get("about") or "")
        if not sec:
            nosec.append(full)
        cap, h, k = estimate(sec, r["eq"], r["ni"], r.get("rev"), r.get("ta"), per, pbr, r.get("pt")) if sec else (None,) * 3
        how[h] += 1
        biz = [O.SECTOR_BIZ[sec]] if sec in O.SECTOR_BIZ else []
        rows.append([lei, short(full), full, hand[1] if hand else None, N.HOME.get(n, c["country"]), sec, biz, cur, r["end"], *(mil(r.get(x)) for x in ("rev", "op", "pt", "ni", "eq", "ta", "cash", "ocf", "div")),
                     [p["end"], *(mil(p.get(x)) for x in ("rev", "op", "pt", "ni", "eq"))] if p else None, mil(cap), h, k, N.US.get(n), c.get("url"), r.get("eps")])
    rows.sort(key=lambda r: -((r[9] or 0) * fx[r[7]]))
    own = links(rows)
    old = F.read_json(U / "eu.json", {}) or {}
    if len(rows) < len(old.get("companies", [])) * 0.8:
        raise RuntimeError("会社が急に減ったので、前のデータを残す")
    F.write_json(U / "eu.json", {"updated": today.isoformat(), "src": "filings.xbrl.org（XBRL International）", "per": per, "pbr": pbr, "links": own, "fields": FIELDS, "companies": rows}, compact=True)
    log(f"[欧州] 読んだ {len(st['cos'])} 社 → 画面 {len(rows)} 社。外した理由: {dict(why)}。値段の決め方: {dict(how)}")
    log(f"[欧州] 業種が分からない {len(nosec)}: {nosec[:40]}")
    log(f"[欧州] 日本の上場企業との持ち株: {own}")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=30)
    ap.add_argument("--build", action="store_true", help="通信せず、画面用ファイルだけ作り直す")
    a = ap.parse_args(argv)
    if not a.build:
        collect(a.minutes)
    build()


if __name__ == "__main__":
    main()
