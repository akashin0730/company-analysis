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
        if info is None:
            try:
                sub = F.sec_json(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")
                forms = sub.get("filings", {}).get("recent", {}).get("form", [])
                info = {"sic": sub.get("sic"), "fye": sub.get("fiscalYearEnd"),
                        "k": "10-K" in forms, "f": "20-F" in forms}
            except Exception as e:
                log(f"[名簿] CIK {cik} 失敗: {e}")
                continue
            sic_cache[str(cik)] = info
        if i % 500 == 0:
            log(f"[名簿] 米国 {i}/{len(by_cik)} 社 ({time.time() - t0:.0f}秒)")
        sec = sic_sector(info.get("sic"))
        if not sec or not info.get("k"):
            continue  # 年次報告書（10-K）を出していない会社（外国企業・ファンド等）は対象外
        out.append({"id": f"US_{r['ticker'].upper().replace('-', '.')}", "market": "us", "ticker": r["ticker"].upper(),
                    "cik": cik, "name": r["name"], "sector": sec, "sic": info.get("sic"), "exchange": r["exchange"]})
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
            out, _texts, dei = F.jp_parse_doc(rows, t)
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
        meta["done"] = True
        done += 1
        if done % 100 == 0:
            log(f"[EDINET] {done} 件処理")
            save_state(st)
        time.sleep(0.3)
    save_state(st)
    log(f"[EDINET] 今回 {done} 件")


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
                    facts, _ = F.us_facts(cf)
                except Exception as e:
                    log(f"[SEC] {c['ticker']} 失敗: {e}")
                    continue
                store = {"facts": {k: {"_f": max((v["filed"] for v in ms.values()), default=""),
                                       **{mm: v["v"] for mm, v in ms.items()}} for k, ms in facts.items()},
                         "name_en": cf.get("entityName"), "accounting": "US GAAP", "src": []}
                latest = max(((v["filed"], v["src"]) for ms in facts.values() for v in ms.values()), default=None)
                if latest:
                    store["src"] = [{"doc": latest[1], "filed": latest[0], "desc": "SEC XBRL（10-K・10-Q）",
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


def step_views():
    """data/u/view/<id>.json（会社ごと）と data/u/sector/<業種>.json（業種ごとの一覧）、data/u/index.json（検索用）を作る。"""
    comp = F.read_json(U / "companies.json", None)
    if not comp:
        return
    by_sector: dict[str, list] = {}
    search = []
    for c in comp["companies"]:
        store = F.read_json(U / "co" / f"{c['id']}.json", None)
        if not store:
            continue
        annual, interim = F.rows_from_facts(store.get("facts", {}), c["market"])
        if not annual:
            continue
        view = {"id": c["id"], "name": c["name"], "name_en": store.get("name_en"), "market": c["market"],
                "code": c.get("code") or c.get("ticker"), "sector": c["sector"], "sector_name": SECTORS[c["sector"]],
                "segment": c.get("segment") or c.get("exchange"),
                "currency": "JPY" if c["market"] == "jp" else "USD", "accounting": store.get("accounting"),
                "annual": annual, "interim": interim,
                "sources": [{"type": "", "desc": s.get("desc"), "filed": s.get("filed"), "url": s.get("url")} for s in store.get("src", [])]}
        view["interim"] = view["interim"][-8:]
        F.write_json(U / "view" / f"{c['id']}.json", _round(view), compact=True)
        s = F._summary(view)
        s = _round({k: v for k, v in s.items() if v is not None and k != "name_en"})
        by_sector.setdefault(c["sector"], []).append(s)
        search.append([c["id"], c["name"], store.get("name_en") or "", s["code"], c["sector"]])
    stats = {}
    for sec, rows in by_sector.items():
        F.write_json(U / "sector" / f"{sec}.json", {"sector": sec, "name": SECTORS[sec], "companies": rows}, compact=True)
        st = {}
        for m in ("jp", "us"):
            # 米国は赤字の小さな新興企業が多く中央値が下がるので、売上100億円（米国は1ドル150円換算）以上の会社で比べる
            allm = [r for r in rows if r["market"] == m]
            rs = [r for r in allm if (r.get("revenue") or 0) * (1 if m == "jp" else 150) >= 1e10]
            st[m] = {"n": len(allm), "nc": len(rs), "margin": _med([r.get("pretax_margin", r.get("op_margin")) for r in rs]),
                     "growth": _med([r.get("rev_cagr3") for r in rs]), "roe": _med([r.get("roe") for r in rs])}
        stats[sec] = _round(st)
    F.write_json(U / "index.json", {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                                    "sectors": SECTORS, "financial": sorted(FINANCIAL), "stats": stats,
                                    "fields": ["id", "name", "name_en", "code", "sector"], "companies": search}, compact=True)
    log(f"[画面] {len(search)} 社")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["list", "jp", "us", "views", "all"])
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 240))
    ap.add_argument("--backfill-days", type=int, default=400)
    a = ap.parse_args(argv)
    t0 = time.time()
    try:
        if a.step in ("list", "all"):
            step_list()
        if a.step in ("us", "all"):
            step_us()
        if a.step in ("jp", "all"):
            step_jp(a.minutes - (time.time() - t0) / 60, a.backfill_days)
    finally:
        if a.step != "list":
            step_views()


if __name__ == "__main__":
    main()
