#!/usr/bin/env python3
"""全業種の上場企業（日本 約3,900社・米国 約5,000社）の決算数値を集める。

詳しく見る38社（data/watchlist.json）は fetch.py が本文まで取る。こちらは数字だけを広く浅く取る。

    python scripts/universe.py list         # 名簿と業種分類を作る（data/u/companies.json）
    python scripts/universe.py jp --minutes 280   # 日本: 各社の最新の有価証券報告書を読む（時間で区切って続きは次回）
    python scripts/universe.py us           # 米国: SEC の一括ファイル companyfacts.zip から全社分を読む
    python scripts/universe.py views        # 画面用ファイルを作り直す

業種は東証33業種にそろえる。米国は SEC の業種コード（SIC）を33業種に読み替える（SIC_MAP）。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import os
import re
import sys
import tempfile
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import holders as H  # noqa: E402

U = F.DATA / "u"
log = F.log

SECTORS = {
    "0050": "水産・農林業", "1050": "鉱業", "2050": "建設業", "3050": "食料品", "3100": "繊維製品",
    "3150": "パルプ・紙", "3200": "化学", "3250": "医薬品", "3300": "石油・石炭製品", "3350": "ゴム製品",
    "3400": "ガラス・土石製品", "3450": "鉄鋼", "3500": "非鉄金属", "3550": "金属製品", "3600": "機械",
    "3650": "電気機器", "3700": "輸送用機器", "3750": "精密機器", "3800": "その他製品", "4050": "電気・ガス業",
    "5050": "陸運業", "5100": "海運業", "5150": "空運業", "5200": "倉庫・運輸関連業", "5250": "情報・通信業",
    "6050": "卸売業", "6100": "小売業", "7050": "銀行業", "7100": "証券、商品先物取引業", "7150": "保険業",
    "7200": "その他金融業", "8050": "不動産業", "9050": "サービス業",
}
SECTOR_BY_NAME = {v: k for k, v in SECTORS.items()}
# 規模をそろえるためだけの目安の為替（1単位あたりの円）。画面側 app.js の FX と同じ値
# 通貨をまたいで比べるための円の目安（data/fx.json。app.js・ask.js と同じ表）。表に無い通貨は比べる対象から外す
FX_JPY = json.loads((F.DATA / "fx.json").read_text(encoding="utf-8"))["jpy"]
FINANCIAL = {"7050", "7100", "7150", "7200"}  # 売上高の考え方が違う業種

# 米国 SIC → 東証33業種。上から順に最初に当てはまったものを使う（範囲は両端を含む）
SIC_MAP = [
    (6770, 6770, None),  # 特別買収目的会社（SPAC）は除く
    (9995, 9999, None),
    (2833, 2836, "3250"), (2711, 2731, "5250"), (3570, 3579, "3650"), (3080, 3089, "3200"),
    (4220, 4229, "5200"), (4950, 4959, "9050"), (7370, 7379, "5250"), (7810, 7819, "5250"),
    (100, 999, "0050"), (1000, 1499, "1050"), (1500, 1799, "2050"), (2000, 2199, "3050"),
    (2200, 2399, "3100"), (2400, 2599, "3800"), (2600, 2699, "3150"), (2700, 2799, "3800"),
    (2800, 2899, "3200"), (2900, 2999, "3300"), (3000, 3069, "3350"), (3100, 3199, "3800"),
    (3200, 3299, "3400"), (3300, 3329, "3450"), (3330, 3399, "3500"), (3400, 3499, "3550"),
    (3500, 3599, "3600"), (3600, 3699, "3650"), (3700, 3799, "3700"), (3800, 3899, "3750"),
    (3900, 3999, "3800"), (4000, 4299, "5050"), (4400, 4499, "5100"), (4500, 4599, "5150"),
    (4600, 4699, "4050"), (4700, 4799, "5200"), (4800, 4899, "5250"), (4900, 4999, "4050"),
    (5000, 5199, "6050"), (5200, 5999, "6100"), (6000, 6099, "7050"), (6100, 6199, "7200"),
    (6200, 6299, "7100"), (6300, 6411, "7150"), (6500, 6599, "8050"), (6798, 6798, "8050"),
    (6700, 6799, "7200"), (7000, 8999, "9050"),
]
US_EXCHANGES = {"NYSE", "Nasdaq", "NYSE American", "NYSE MKT", "NYSE Arca", "CBOE", "BATS"}


def sic_sector(sic) -> str | None:
    try:
        n = int(sic)
    except (TypeError, ValueError):
        return None
    for lo, hi, sec in SIC_MAP:
        if lo <= n <= hi:
            return sec
    return None


def load_state():
    return F.read_json(U / "state.json", {})


def save_state(st):
    F.write_json(U / "state.json", st, compact=True)


# ============================================================== 名簿

JPX_URL = "https://www.jpx.co.jp/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_j.xls"
EDINET_CODELIST = "https://disclosure2dl.edinet-fsa.go.jp/searchdocument/codelist/Edinetcode.zip"


def jp_list() -> list[dict]:
    """東証の上場銘柄一覧（JPX）から内国株式だけを取る。取れなければ EDINET コードリストを使う。"""
    out = []
    try:
        import xlrd  # JPX の一覧は古い Excel 形式
        book = xlrd.open_workbook(file_contents=F.http_get(JPX_URL, {"User-Agent": "Mozilla/5.0"}))
        sh = book.sheet_by_index(0)
        head = [str(x).strip() for x in sh.row_values(0)]
        col = {h: i for i, h in enumerate(head)}
        for r in range(1, sh.nrows):
            row = sh.row_values(r)
            mkt = str(row[col["市場・商品区分"]])
            if "内国株式" not in mkt:
                continue
            code = str(row[col["コード"]]).replace(".0", "").strip()
            sec = str(row[col["33業種コード"]]).replace(".0", "").strip().zfill(4)
            if sec not in SECTORS:
                continue
            out.append({"id": f"JP_{code}", "market": "jp", "code": code, "name": str(row[col["銘柄名"]]).strip(),
                        "sector": sec, "segment": mkt.replace("（内国株式）", "")})
        log(f"[名簿] JPX から日本 {len(out)} 社")
        return out
    except Exception as e:
        log(f"[名簿] JPX の一覧を読めません ({e})。EDINET コードリストを使います")
    blob = F.http_get(EDINET_CODELIST, {"User-Agent": "Mozilla/5.0"})
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        text = z.read(z.namelist()[0]).decode("cp932")
    lines = text.splitlines()[1:]  # 1行目はダウンロード日
    missed: dict[str, int] = {}
    for r in csv.DictReader(lines):
        code = (r.get("証券コード") or "").strip()
        if r.get("上場区分") != "上場" or not code:
            continue
        ind = (r.get("提出者業種") or "").strip()
        # EDINET の業種名は東証33業種と少し違うことがある（例「倉庫・運輸関連」）ので前方一致でも探す
        sec = SECTOR_BY_NAME.get(ind) or next((k for k, v in SECTORS.items() if ind and (v.startswith(ind) or ind.startswith(v))), None)
        if not sec:
            missed[ind] = missed.get(ind, 0) + 1
            continue
        out.append({"id": f"JP_{code[:4]}", "market": "jp", "code": code[:4],
                    "name": r["提出者名"].replace("株式会社", "").strip(), "sector": sec})
    log(f"[名簿] EDINET コードリストから日本 {len(out)} 社。業種が合わず除いたもの: {missed}")
    return out


def _country(sub: dict) -> dict:
    """SEC の提出者情報から本社の国（米国なら "US"）。米国上場の外国企業を「〇〇・米国上場」と表示するのに使う。"""
    a = (sub.get("addresses") or {}).get("business") or {}
    if not a.get("isForeignLocation"):
        return {"ctry": "US"}
    return {"ctry": a.get("countryCode") or a.get("country") or a.get("stateOrCountryDescription") or "?"}


def us_list(st: dict) -> list[dict]:
    """SEC の上場企業一覧から、NYSE・Nasdaq 等の会社を CIK ごとに1つにまとめ、業種コードを付ける。"""
    data = json.loads(F.http_get("https://www.sec.gov/files/company_tickers_exchange.json", F.sec_headers()))
    f = data["fields"]
    by_cik: dict[int, dict] = {}
    for row in data["data"]:
        r = dict(zip(f, row))
        if r.get("exchange") not in US_EXCHANGES or not r.get("ticker"):
            continue
        by_cik.setdefault(int(r["cik"]), r)  # 先頭が主な銘柄
    sic_cache = st.setdefault("sic", {})
    out = []
    t0 = time.time()
    for i, (cik, r) in enumerate(by_cik.items()):
        info = sic_cache.get(str(cik))
        if info is None or "ctry" not in info:
            try:
                sub = F.sec_json(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")
                forms = sub.get("filings", {}).get("recent", {}).get("form", [])
                info = {"sic": sub.get("sic"), "fye": sub.get("fiscalYearEnd"),
                        "k": "10-K" in forms, "f": "20-F" in forms, "f40": "40-F" in forms, **_country(sub)}
            except Exception as e:
                log(f"[名簿] CIK {cik} 失敗: {e}")
                continue
            sic_cache[str(cik)] = info
        if i % 500 == 0:
            log(f"[名簿] 米国 {i}/{len(by_cik)} 社 ({time.time() - t0:.0f}秒)")
        sec = sic_sector(info.get("sic"))
        if not sec or not (info.get("k") or info.get("f") or info.get("f40")):
            continue  # 年次報告書（10-K・20-F・40-F）を出していない会社（ファンド等）は対象外
        out.append({"id": f"US_{r['ticker'].upper().replace('-', '.')}", "market": "us", "ticker": r["ticker"].upper(),
                    "cik": cik, "name": r["name"], "sector": sec, "sic": info.get("sic"), "exchange": r["exchange"],
                    **({"country": info["ctry"]} if info.get("ctry") not in (None, "", "US") else {})})
    log(f"[名簿] 米国 {len(out)} 社（候補 {len(by_cik)}）")
    return out


def step_list():
    st = load_state()
    jp, us = jp_list(), us_list(st)
    seen, rows = set(), []
    for c in jp + us:
        if c["id"] not in seen:
            seen.add(c["id"])
            rows.append(c)
    F.write_json(U / "companies.json", {"updated": dt.date.today().isoformat(), "sectors": SECTORS, "companies": rows})
    save_state(st)
    from collections import Counter
    cnt = Counter((c["market"], c["sector"]) for c in rows)
    for sec, name in SECTORS.items():
        log(f"  {name:<12} 日本 {cnt[('jp', sec)]:>4}  米国 {cnt[('us', sec)]:>4}")


# ============================================================== 数値の保存
# data/u/co/<id>.json = {"facts": {period_key: {"_f": 提出日, metric: 値}}, "src": [{doc, desc, filed, url}]}

def merge(store: dict, out: dict, filed: str):
    facts = store.setdefault("facts", {})
    for key, ms in out.items():
        cur = facts.setdefault(key, {})
        newer = filed >= cur.get("_f", "")
        for m, v in ms.items():
            if newer or m not in cur:
                cur[m] = v
        if newer:
            cur["_f"] = filed


def add_src(store: dict, src: dict):
    srcs = [s for s in store.get("src", []) if s["doc"] != src["doc"]] + [src]
    store["src"] = sorted(srcs, key=lambda s: s.get("filed", ""), reverse=True)[:4]


# ============================================================== 日本

def step_jp(minutes: float, backfill_days: int):
    deadline = time.time() + minutes * 60
    comp = F.read_json(U / "companies.json", None)
    if not comp:
        raise SystemExit("先に list を実行してください")
    codes = {c["code"]: c for c in comp["companies"] if c["market"] == "jp"}
    st = load_state()
    docs = st.setdefault("jp_docs", {})  # 証券コード → 最新の有報・半期報告書
    today = dt.date.today()
    last = st.get("jp_scanned_until")
    day = dt.date.fromisoformat(last) + dt.timedelta(days=1) if last else today - dt.timedelta(days=backfill_days)
    n = 0
    while day <= today:
        for d in F.edinet_list(day):
            code = (d.get("secCode") or "")[:4]
            t = d.get("docTypeCode")
            if code not in codes or t not in ("120", "160"):
                continue
            if d.get("withdrawalStatus") not in (None, "0") or d.get("csvFlag") != "1":
                continue
            if "信託" in (d.get("docDescription") or ""):  # 会社が受託者などとして出す信託受益証券の有報。会社の決算ではない
                continue
            slot = docs.setdefault(code, {})
            cur = slot.get(t)
            sub = d.get("submitDateTime") or ""
            if not cur or sub >= cur["submitted"]:
                slot[t] = {"doc": d["docID"], "submitted": sub, "desc": d.get("docDescription"), "done": False}
        n += 1
        if n % 60 == 0:
            log(f"[EDINET] {day} まで確認")
            st["jp_scanned_until"] = day.isoformat()
            save_state(st)
        time.sleep(0.2)
        day += dt.timedelta(days=1)
    st["jp_scanned_until"] = (today - dt.timedelta(days=1)).isoformat()
    save_state(st)

    # 本文の抜き出しを始めた（版を上げた）ときは、有報を全部読み直す
    # 項目を足したときは有報だけ読み直す（半期報告書には人的資本などの項目が無い）
    if st.get("jp_fields_v") != F.PARSER_VERSION:
        for slot in docs.values():
            if "120" in slot:
                slot["120"]["done"] = False
        st["jp_fields_v"] = F.PARSER_VERSION
    if st.get("jp_text_v") != TEXT_V:
        for slot in docs.values():
            if "120" in slot:
                slot["120"]["done"] = False
        st["jp_text_v"] = TEXT_V
    # 有報を先に（5年分の数字が入っている）、そのあと半期報告書
    todo = [(code, t) for t in ("120", "160") for code, slot in docs.items() if t in slot and not slot[t]["done"]]
    log(f"[EDINET] 未処理 {len(todo)} 件")
    done = 0
    for code, t in todo:
        if time.time() > deadline:
            log(f"[EDINET] 時間切れ。残り {len(todo) - done} 件は次回")
            break
        meta = docs[code][t]
        c = codes.get(code)
        if not c:
            continue
        try:
            rows = F.edinet_csv_rows(meta["doc"])
            out, texts, dei = F.jp_parse_doc(rows, t)
        except Exception as e:
            log(f"[EDINET] {code} {meta['doc']} 失敗: {e}")
            meta["fail"] = meta.get("fail", 0) + 1
            if meta["fail"] >= 3:
                meta["done"] = True
            continue
        p = U / "co" / f"{c['id']}.json"
        store = F.read_json(p, {})
        filed = meta["submitted"][:10]
        merge(store, out, filed)
        store["name_en"] = dei.get("FilerNameInEnglishDEI") or store.get("name_en")
        store["accounting"] = dei.get("AccountingStandardsDEI") or store.get("accounting")
        add_src(store, {"doc": meta["doc"], "desc": meta.get("desc"), "filed": filed,
                        "url": f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{meta['doc']}"})
        F.write_json(p, store, compact=True)
        if texts:
            write_excerpt(c["id"], texts.get("business", ""),
                          [texts.get(k, "") for k in ("policy", "mdna", "rnd", "sustainability", "business")],
                          {"doc": meta["doc"], "filed": filed, "desc": meta.get("desc"),
                           "url": f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{meta['doc']}"}, "jp")
        meta["done"] = True
        done += 1
        if done % 100 == 0:
            log(f"[EDINET] {done} 件処理")
            save_state(st)
        time.sleep(0.3)
    save_state(st)
    log(f"[EDINET] 今回 {done} 件")


# ============================================================== 本文の抜き出し（要約ではなく原文の一部）
# data/u/text/<id>.json = {"business": 事業の説明の冒頭, "dx": [DX・デジタル・AIに触れた文], "doc", "filed", "desc", "url"}

TEXT_V = 1
US_TEXT_V = 3  # 米国の抜き出しを変えたら上げる（2: 本文中の参照を見出しと取り違えない、3: 「—B. Business Overview」のような参照も除く）
DX_JP = re.compile(r"DX|ＤＸ|デジタル|生成AI|生成ＡＩ|AI|ＡＩ|人工知能|IoT|ＩｏＴ|ロボット|自動化|データ活用|クラウド|BIM|ＢＩＭ")
DX_EN = re.compile(r"\bdigital|artificial intelligence|\bAI\b|machine learning|automation|generative|data analytics|"
                   r"cloud-based|digitiz|digitaliz|robotic", re.I)


def _sentences(text: str, market: str) -> list[str]:
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\d+ Table of Contents", " ", text)  # 10-K のページ区切り
    parts = re.split(r"(?<=。)" if market == "jp" else r"(?<=[.!?])\s+(?=[A-Z])", text)
    return [p.strip() for p in parts if p.strip()]


def _head(text: str, market: str, limit: int = 700) -> str:
    """事業の説明の冒頭。見出しや注記を飛ばし、文の切れ目で止める。"""
    out = ""
    text = re.sub(r"^\s*[\d０-９]*\s*【[^】]*】", "", text)  # 見出し「３ 【事業の内容】」
    text = re.sub(r"(?i)^\s*(part i\s*)?items?\s*(1|4|7)\.?\s*((and|&)\s*2\.?\s*)?((description\s+of\s+(the\s+)?|our\s+)?business(\s*(and|&)\s*properties)?|information on the company|management.s discussion and analysis of financial condition and results of operations)\s*", "", text)
    for sent in _sentences(text, market):
        if len(out) + len(sent) > limit and out:
            break
        out += sent + ("" if market == "jp" else " ")
    return out.strip()[:limit + 200]


def write_excerpt(cid: str, business: str, sources: list[str], meta: dict, market: str):
    rx = DX_JP if market == "jp" else DX_EN
    seen, dx = set(), []
    for text in sources:
        for sent in _sentences(text or "", market):
            # 景気の話（「世界経済は…AI投資が…」）は会社の取り組みではないので除く
            if not (25 <= len(sent) <= 320) or not rx.search(sent) or re.search(r"世界経済|景気|economy|economic conditions", sent):
                continue
            key = sent[:40]
            if key in seen:
                continue
            seen.add(key)
            dx.append(sent)
            if len(dx) >= 8:
                break
        if len(dx) >= 8:
            break
    F.write_json(U / "text" / f"{cid}.json", {**meta, "business": _head(business or "", market), "dx": dx}, compact=True)


def step_ustext(minutes: float):
    """米国: 各社の最新の年次報告書（10-K・20-F）の本文から、事業の説明の冒頭とDXに触れた文を抜き出す。"""
    deadline = time.time() + minutes * 60
    comp = F.read_json(U / "companies.json", None)
    st = load_state()
    seen = st.setdefault("us_text", {})
    n = 0
    for c in comp["companies"]:
        if c["market"] != "us" or not (U / "view" / f"{c['id']}.json").exists():
            continue
        if time.time() > deadline:
            log("[SEC本文] 時間切れ。続きは次回")
            break
        try:
            sub = F.sec_json(f"https://data.sec.gov/submissions/CIK{c['cik']:010d}.json")
            rec = sub["filings"]["recent"]
            i = next((i for i, f in enumerate(rec["form"]) if f in ("10-K", "20-F")), None)
            if i is None:
                continue
            accn = rec["accessionNumber"][i]
            if seen.get(c["id"]) == f"{accn}:{US_TEXT_V}" and \
                    (F.read_json(U / "text" / f"{c['id']}.json", {}) or {}).get("business"):
                continue
            url = f"https://www.sec.gov/Archives/edgar/data/{c['cik']}/{accn.replace('-', '')}/{rec['primaryDocument'][i]}"
            raw = F.http_get(url, F.sec_headers(), timeout=120).decode("utf-8", errors="replace")
            time.sleep(0.15)
            text = F.html_to_text(raw)
            if rec["form"][i] == "20-F":
                secs = {"business": _longest(text, r"item\s*4\s*[.:\-\u2013\u2014]?\s*information\s+on\s+the\s+company", r"item\s*4a\.?|item\s*5\.?\s*operating"),
                        "mdna": _longest(text, r"item\s*5\.?\s*operating\s+and\s+financial", r"item\s*6\.?\s*directors")}
            else:
                secs = F._10k_sections(text)
            if not secs.get("business"):
                secs["business"] = F.overview_section(text)
            if not secs.get("business"):
                # 見出しが見つからない書類は、経営者による分析（MD&A）の冒頭で代える
                secs["business"] = re.sub(r"(?is)^.{0,200}?\b(overview|general)\b", r"\1", secs.get("mdna", ""), count=1)
            write_excerpt(c["id"], secs.get("business", ""), [secs.get("business", ""), secs.get("mdna", "")],
                          {"doc": accn, "filed": rec["filingDate"][i], "desc": f"{rec['form'][i]}（期末 {rec['reportDate'][i]}）", "url": url}, "us")
            seen[c["id"]] = f"{accn}:{US_TEXT_V}"
            n += 1
            if n % 200 == 0:
                log(f"[SEC本文] {n} 社")
                save_state(st)
        except Exception as e:
            log(f"[SEC本文] {c['ticker']} 失敗: {e}")
    save_state(st)
    log(f"[SEC本文] 今回 {n} 社")


def _longest(text, start, end):
    return F.longest_section(text, start, end)


# ============================================================== 米国

BULK = "https://www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip"


def step_us():
    comp = F.read_json(U / "companies.json", None)
    if not comp:
        raise SystemExit("先に list を実行してください")
    want = {c["cik"]: c for c in comp["companies"] if c["market"] == "us"}
    with tempfile.TemporaryDirectory() as tmp:
        zp = Path(tmp) / "companyfacts.zip"
        log("[SEC] 一括ファイルをダウンロード中")
        req = F.urllib.request.Request(BULK, headers=F.sec_headers())
        with F.urllib.request.urlopen(req, timeout=600) as r, open(zp, "wb") as fo:
            while chunk := r.read(1 << 20):
                fo.write(chunk)
        log(f"[SEC] {zp.stat().st_size / 1e6:.0f} MB")
        n = 0
        with zipfile.ZipFile(zp) as z:
            for name in z.namelist():
                m = re.match(r"CIK(\d+)\.json$", name)
                if not m or int(m.group(1)) not in want:
                    continue
                c = want[int(m.group(1))]
                try:
                    cf = json.loads(z.read(name))
                    facts, extra = F.us_facts(cf)
                except Exception as e:
                    log(f"[SEC] {c['ticker']} 失敗: {e}")
                    continue
                store = {"facts": {k: {"_f": max((v["filed"] for v in ms.values()), default=""),
                                       **{mm: v["v"] for mm, v in ms.items()}} for k, ms in facts.items()},
                         "name_en": cf.get("entityName"), "currency": extra["currency"],
                         "accounting": "IFRS" if extra["ifrs"] else "US GAAP", "src": []}
                if extra["currency"] == "JPY":
                    continue  # 日本企業の米国上場分（トヨタ・ソニー等）は日本側のデータを使う
                latest = max(((v["filed"], v["src"]) for ms in facts.values() for v in ms.values()), default=None)
                if latest:
                    store["src"] = [{"doc": latest[1], "filed": latest[0], "desc": "SEC XBRL（10-K・10-Q・20-F・40-F）",
                                     "url": f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={c['cik']}&type=10-K"}]
                F.write_json(U / "co" / f"{c['id']}.json", store, compact=True)
                n += 1
                if n % 500 == 0:
                    log(f"[SEC] {n} 社")
    log(f"[SEC] {n} 社を更新")


# ============================================================== 画面用

def _round(x):
    """保存サイズを抑えるため、比率は小数4桁、金額は整数にする。"""
    if isinstance(x, float):
        return round(x, 4) if abs(x) < 100 else (int(x) if x == int(x) else round(x, 2))
    if isinstance(x, list):
        return [_round(i) for i in x]
    if isinstance(x, dict):
        return {k: _round(v) for k, v in x.items()}
    return x


def _med(xs):
    xs = sorted(x for x in xs if x is not None)
    if len(xs) < 3:
        return None  # 3社未満では中央値を出さない
    n = len(xs)
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2


def _bank_revenue(facts: dict) -> dict:
    """銀行・保険の有報では「経常収益」（売上にあたる）が OrdinaryIncome という要素名で出るため、
    経常利益の欄に入ってしまう。売上がどの期にも無く、その値が利益よりずっと大きい会社は、全期を売上として扱う。"""
    if any(ms.get("revenue") is not None for ms in facts.values()):
        return facts
    def big(ms):
        oi = ms.get("ordinary_income")
        ref = ms.get("pretax_income") if ms.get("pretax_income") is not None else ms.get("net_income")
        return oi is not None and ref is not None and oi > 1.5 * abs(ref)
    if not any(big(ms) for ms in facts.values()):
        return facts
    out = {}
    for k, ms in facts.items():
        ms = dict(ms)
        if ms.get("ordinary_income") is not None:
            ms["revenue"] = ms.pop("ordinary_income")
        out[k] = ms
    return out


# M&A の画面（ma.js）用に、時価総額の出る会社だけを1社1行にしたもの。金額は百万（その会社の通貨）
MA_FIELDS = ["id", "name", "sec", "cur", "fy", "rev", "op", "ni", "eq", "cash", "ocf", "cap", "price", "m", "g", "payout", "amort",
             "stable", "fund", "act", "top10", "dispersed", "takeover", "parent", "country", "pd"]  # pd: いつの株価か


def _ma_row(s: dict, view: dict) -> list | None:
    if not s.get("market_cap") or not s.get("revenue") or s.get("net_income") is None:
        return None
    old = (dt.date.today() - dt.timedelta(days=913)).isoformat()
    if (s.get("fy_end") or "") < old:  # 決算が2年半以上前で止まっている会社
        return None
    last = view["annual"][-2:]
    new = lambda k: next((r[k] for r in reversed(last) if r.get(k) is not None), None)
    mil = lambda x: None if x is None else round(x / 1e6, 1 if abs(x) < 1e9 else None)
    r4 = lambda x: None if x is None else round(x, 4)
    op = s.get("operating_income")
    if op is None:
        op = new("pretax_income")
    return [s["id"], s["name"], s["sector"], s["currency"], s["fy_end"][:7], mil(s["revenue"]), mil(op), mil(s["net_income"]), mil(s.get("equity")),
            mil(new("cash")), mil(new("ocf")), mil(s["market_cap"]), s.get("price"), r4(s.get("pretax_margin", s.get("op_margin"))), r4(s.get("rev_cagr3")),
            r4(s.get("payout")), 1 if view.get("accounting") == "Japan GAAP" else 0,  # 日本基準だけ、のれんを毎年償却する
            r4(s.get("stable")), r4(s.get("fund")), r4(s.get("act")), r4(s.get("top10")), s.get("dispersed"), s.get("takeover"), s.get("parent"), s.get("country"), s.get("price_date")]


def step_views():
    """data/u/view/<id>.json（会社ごと）と data/u/sector/<業種>.json（業種ごとの一覧）、data/u/index.json（検索用）を作る。"""
    comp = F.read_json(U / "companies.json", None)
    if not comp:
        return
    by_sector: dict[str, list] = {}
    search, deals = [], []
    for c in comp["companies"]:
        store = F.read_json(U / "co" / f"{c['id']}.json", None)
        if not store:
            continue
        facts = store.get("facts", {})
        if c["market"] == "jp":
            facts = _bank_revenue(facts)
        annual, interim = F.rows_from_facts(facts, c["market"])
        if not annual:
            continue
        view = {"id": c["id"], "name": c["name"], "name_en": store.get("name_en"), "market": c["market"],
                "code": c.get("code") or c.get("ticker"), "sector": c["sector"], "sector_name": SECTORS[c["sector"]],
                "segment": c.get("segment") or c.get("exchange"),
                "currency": "JPY" if c["market"] == "jp" else store.get("currency") or "USD", "accounting": store.get("accounting"),
                "annual": annual, "interim": interim,
                "sources": [{"type": "", "desc": s.get("desc"), "filed": s.get("filed"), "url": s.get("url")} for s in store.get("src", [])]}
        view["interim"] = view["interim"][-8:]
        view.update({k: c[k] for k in ("sic", "country") if c.get(k)})
        F.write_json(U / "view" / f"{c['id']}.json", _round(view), compact=True)
        s = F._summary(view)
        s = _round({k: v for k, v in s.items() if v is not None and k != "name_en"})
        if c["market"] == "jp":  # 大株主から 安定株主・ファンドの持ち株・買収されやすさの目安（scripts/holders.py）
            s.update(H.profile(H.refresh_rel(c["id"]), s))
        if c["market"] == "us":  # 機関投資家の大株主（13F。scripts/us_holders.py）
            s.update(H.profile_us(F.read_json(U / "holders" / f"{c['id']}.json", None)))
        if c["market"] == "us":  # 自動車メーカーなどの細かい絞り込み（SIC）と、米国上場の外国企業の国
            s.update({k: c[k] for k in ("sic", "country") if c.get(k)})
        by_sector.setdefault(c["sector"], []).append(s)
        deals.append(_ma_row(s, view))
        search.append([c["id"], c["name"], store.get("name_en") or "", s["code"], c["sector"]])
    stats = {}
    for sec, rows in by_sector.items():
        F.write_json(U / "sector" / f"{sec}.json", {"sector": sec, "name": SECTORS[sec], "companies": rows}, compact=True)
        st = {}
        for m in ("jp", "us"):
            # 米国は赤字の小さな新興企業が多く中央値が下がるので、売上100億円（外貨は data/fx.json の目安で円換算）以上の会社で比べる
            allm = [r for r in rows if r["market"] == m]
            # 決算が2年半以上前で止まっている会社（上場廃止・提出停止など）は比べる対象から外す
            old = (dt.date.today() - dt.timedelta(days=913)).isoformat()
            rs = [r for r in allm if (r.get("revenue") or 0) * FX_JPY.get(r.get("currency"), 0) >= 1e10
                  and (r.get("end") or r.get("fy_end") or "9") >= old]
            st[m] = {"n": len(allm), "nc": len(rs), "margin": _med([r.get("pretax_margin", r.get("op_margin")) for r in rs]),
                     "growth": _med([r.get("rev_cagr3") for r in rs]), "roe": _med([r.get("roe") for r in rs])}
        stats[sec] = _round(st)
    F.write_json(U / "index.json", {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                                    "sectors": SECTORS, "financial": sorted(FINANCIAL), "stats": stats,
                                    "fields": ["id", "name", "name_en", "code", "sector"], "companies": search}, compact=True)
    F.write_json(U / "shares.json", {"note": "時価総額に使う株式数（自己株式を除く）。有報の大株主の持ち株数÷割合から", "n": dict(sorted(F.NET_SHARES.items()))}, compact=True)
    F.write_json(U / "ma.json", {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d"), "fields": MA_FIELDS,
                                 "companies": [r for r in deals if r]}, compact=True)
    log(f"[画面] {len(search)} 社")


# ============================================================== 株価（公的な公開データだけを使う。PER と時価総額の概算に使う）
# 日本: 有価証券報告書の PER × 1株利益などから決算期末の株価を出す（scripts/jp_px.py）
# 米国: SEC の Fails-to-Deliver（受け渡しが遅れた株の一覧。月2回公開）に載っている終値。直近の分で2〜6週間前の値になる
# data/u/prices.json = {"v": 2, "updated": ..., "source": {"jp": ..., "us": ...}, "p": {会社ID: [株価, 日付]（日本は [株価, 期末日, 出し方, 1株利益]）}}

FTD_FILES = 12  # 約半年分。小さい会社は、受け渡しの遅れが無い半月は載らない


def ftd_prices(comp: list[dict]) -> dict[str, list]:
    import us_holders as UH
    norm = lambda t: re.sub(r"[^A-Z0-9]", "", t.upper())  # noqa: E731  BRK-B・BRK.B・BRKB をそろえる
    sym = {norm(c["ticker"]): c["id"] for c in comp if c["market"] == "us" and c.get("ticker")}
    got: dict[str, list] = {}
    for n, u in enumerate(UH.links(UH.FTD_URL, r"cnsfails\d{6}[ab]\.zip$")[:FTD_FILES], 1):  # 新しい順に並んでいる
        z = zipfile.ZipFile(io.BytesIO(F.http_get(u, F.sec_headers())))
        for line in z.read(z.namelist()[0]).decode("latin-1").splitlines()[1:]:
            p = line.split("|")  # 受渡日|CUSIP|記号|株数|名前|前の営業日の終値
            cid = sym.get(norm(p[2])) if len(p) >= 6 and re.fullmatch(r"\d{8}", p[0]) else None
            try:
                price = float(p[5]) if cid else 0
            except ValueError:  # 終値が無いときは "."
                continue
            if price > 0:
                d = dt.date(int(p[0][:4]), int(p[0][4:6]), int(p[0][6:]))
                day = (d - dt.timedelta(days=3 if d.weekday() == 0 else 1)).isoformat()
                if day > got.get(cid, [0, ""])[1]:
                    got[cid] = [price, day]
        log(f"[株価] {u.rsplit('/', 1)[-1]}（{n}件目）まで: {len(got)}/{len(sym)} 社")
        time.sleep(0.3)
    return got


JP_OLD = 550  # 決算期末がこれより前の会社は出さない（日）


def step_prices(minutes: float):
    import jp_px
    comp = [c for c in F.read_json(U / "companies.json", None)["companies"] if (U / "view" / f"{c['id']}.json").exists()]
    old = F.read_json(U / "prices.json", {}) or {}
    keep = {k: v for k, v in old.get("p", {}).items() if old.get("v") == 2}  # 取れなかった側は前のデータのまま
    try:
        got = ftd_prices(comp)
        if len(got) < 0.8 * (sum(k.startswith("US_") for k in keep) or 2500):
            raise RuntimeError(f"{len(got)} 社しか取れない。ファイルの形が変わった可能性がある")
        us = got
    except Exception as e:
        log(f"::warning::[株価] 米国を更新できなかった: {e}")
        us = {k: v for k, v in keep.items() if k.startswith("US_")}
    docs = load_state().get("jp_docs", {})
    px = jp_px.collect({c: s["120"] for c, s in docs.items() if "120" in s}, minutes)
    jp, how = {}, {}
    limit = (dt.date.today() - dt.timedelta(days=JP_OLD)).isoformat()
    for c in comp:
        r = px.get(c.get("code")) if c["market"] == "jp" else None
        x = jp_px.price(r) if r and r["end"] >= limit else None
        if x:
            jp[c["id"]] = [round(x[0], 1 if x[0] < 1000 else None), r["end"], x[1], x[2]]
            how[x[1]] = how.get(x[1], 0) + 1
    log(f"[株価] 米国 {len(us)} 社、日本 {len(jp)} 社 {how}")
    F.write_json(U / "prices.json", {"v": 2, "updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d"),
                                     "source": {"jp": "有価証券報告書のPER・1株利益などから計算した決算期末の値", "us": "米国証券取引委員会（SEC）の Fails-to-Deliver データにある終値"},
                                     "p": {**dict(sorted(jp.items())), **dict(sorted(us.items()))}}, compact=True)


def step_jpold(minutes: float, key: str = "jp_old", days: tuple = (1790, 1460), tag: str = "EDINET過去"):
    """日本: 4〜5年前の有報も読み、5年分の数字をさかのぼって足す（最新の有報と合わせて最大10年）。
    EDINET の書類は5年で見られなくなるので、それより前には戻れない。
    key="jp_mid" では約2年前の有報を読み、主要な経営指標に無い項目（CF・売上総利益など）の抜けを埋める。"""
    deadline = time.time() + minutes * 60
    comp = F.read_json(U / "companies.json", None)
    codes = {c["code"]: c for c in comp["companies"] if c["market"] == "jp"}
    st = load_state()
    old = st.setdefault(key, {})
    today = dt.date.today()
    start, end = today - dt.timedelta(days=days[0]), today - dt.timedelta(days=days[1])
    last = st.get(f"{key}_scanned_until")
    day = max(start, dt.date.fromisoformat(last) + dt.timedelta(days=1)) if last else start
    n = 0
    while day <= end and time.time() < deadline:
        try:
            for d in F.edinet_list(day):
                code = (d.get("secCode") or "")[:4]
                if code not in codes or d.get("docTypeCode") != "120" or d.get("csvFlag") != "1":
                    continue
                if d.get("withdrawalStatus") not in (None, "0"):
                    continue
                sub = d.get("submitDateTime") or ""
                cur = old.get(code)
                # いちばん古い有報（5年前に近いほど、さかのぼれる年が多い）
                if not cur or sub < cur["submitted"]:
                    old[code] = {"doc": d["docID"], "submitted": sub, "done": False}
        except SystemExit as e:
            log(f"[{tag}] {day} 一覧なし: {e}")
        st[f"{key}_scanned_until"] = day.isoformat()
        n += 1
        if n % 60 == 0:
            log(f"[{tag}] {day} まで確認")
            save_state(st)
        time.sleep(0.2)
        day += dt.timedelta(days=1)
    save_state(st)
    todo = [code for code, m in old.items() if not m["done"]]
    log(f"[{tag}] 未処理 {len(todo)} 件")
    done = 0
    for code in todo:
        if time.time() > deadline:
            log(f"[{tag}] 時間切れ。残り {len(todo) - done} 件は次回")
            break
        meta, c = old[code], codes[code]
        try:
            out, _, _ = F.jp_parse_doc(F.edinet_csv_rows(meta["doc"]), "120")
        except Exception as e:
            log(f"[{tag}] {code} {meta['doc']} 失敗: {e}")
            meta["fail"] = meta.get("fail", 0) + 1
            meta["done"] = meta["fail"] >= 3
            continue
        p = U / "co" / f"{c['id']}.json"
        store = F.read_json(p, {})
        merge(store, out, meta["submitted"][:10])  # 新しい書類の値は上書きしない
        F.write_json(p, store, compact=True)
        meta["done"] = True
        done += 1
        if done % 100 == 0:
            log(f"[{tag}] {done} 件処理")
            save_state(st)
        time.sleep(0.3)
    save_state(st)
    log(f"[{tag}] 今回 {done} 件")


def step_probe():
    """有報の要素名を確かめる（取れていない項目の要素名を探すための調査用）。"""
    st = load_state()
    rx = re.compile(r"Employees|Shareholder|SharePrice|Childcare|Wage|Salary|Female|Return", re.I)
    for code in ("1812", "7203", "9984"):
        d = (st["jp_docs"].get(code) or {}).get("120")
        if not d:
            continue
        seen = set()
        for r in F.edinet_csv_rows(d["doc"]):
            local = r["要素ID"].split(":")[-1]
            if local.endswith("TextBlock") or not rx.search(local):
                continue
            k = (r["要素ID"], r.get("コンテキストID", ""), r.get("ユニットID", ""))
            if k in seen:
                continue
            seen.add(k)
            log(f"[調査] {code} {k[0]} | {k[1]} | {k[2]} | {(r.get('値') or '')[:20]}")
    # 米国: 事業の説明が取れない書類の見出しを確かめる
    for tid in ("ACI", "AMAT", "ADC", "AEG", "BHP", "ASML"):
        t = F.read_json(U / "text" / f"US_{tid}.json", {}) or {}
        if not t.get("url"):
            continue
        try:
            text = F.html_to_text(F.http_get(t["url"], F.sec_headers(), timeout=120).decode("utf-8", errors="replace"))
        except Exception as e:
            log(f"[調査] {tid} 取得失敗: {e}"); continue
        log(f"[調査] {tid} 文字数 {len(text)}")
        for m in list(re.finditer(r"item\s*(1|4)\b", text, re.I))[:12]:
            log(f"[調査] {tid} @{m.start()}: {text[max(0, m.start() - 20):m.start() + 90]!r}")
        time.sleep(0.3)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["list", "jp", "us", "ustext", "jpold", "prices", "views", "probe", "all"])
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 240))
    ap.add_argument("--backfill-days", type=int, default=400)
    a = ap.parse_args(argv)
    t0 = time.time()
    if a.step == "probe":
        step_probe()
        return
    try:
        if a.step in ("list", "all"):
            step_list()
        if a.step in ("us", "all"):
            step_us()
        if a.step in ("jp", "all"):
            step_jp(a.minutes - (time.time() - t0) / 60, a.backfill_days)
        if a.step in ("jpold", "all"):
            step_jpold(a.minutes - (time.time() - t0) / 60)
            step_jpold(a.minutes - (time.time() - t0) / 60, "jp_mid", (1075, 700), "EDINET2年前")
        if a.step in ("ustext", "all"):
            step_ustext(a.minutes - (time.time() - t0) / 60)
        if a.step in ("prices", "all"):
            step_prices(max(30.0, a.minutes - (time.time() - t0) / 60))
    finally:
        if a.step not in ("list", "prices"):
            step_views()


if __name__ == "__main__":
    main()
