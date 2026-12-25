#!/usr/bin/env python3
"""有価証券報告書を出している日本の非上場企業（内国法人）を集める。

    python scripts/unlisted.py --minutes 120   # 名簿 → 提出書類の一覧 → 決算・関係会社・セグメント → 画面用ファイル
    python scripts/unlisted.py --views         # 画面用ファイルだけ作り直す（通信なし）

上場企業の集計（業種の中央値・順位・つながり・未来予測）に混ざらないよう、名簿と状態は別のファイルに持つ。
  data/u/state_unlisted.json  名簿・書類の一覧の確認日・読んだ書類
  data/u/co|view|text|rel|seg/JP_E12345.json  上場企業と同じ形（ID は EDINET コード）
  data/u/unlisted.json        一覧。株価が無いので、値段は「純資産 × 同業の上場企業の PBR の中央値」で見積もる
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import os
import re
import statistics
import sys
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import onto as O  # noqa: E402
import relations as R  # noqa: E402
import segments as S  # noqa: E402
import universe as V  # noqa: E402

U = F.DATA / "u"
STATE = U / "state_unlisted.json"
log = F.log
DOC_URL = "https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?"
OLD_DAYS = 913  # 決算が2年半以上前で止まっている会社は出さない
SCAN_V = 2      # 書類の一覧から記録する項目を足したら上げる（一覧を最初から見直す。読んだ書類は読み直さない）
MIN_PEERS = 5   # PBR の中央値を使うのに要る、同業の上場企業の数


def roster(blob: bytes, listed: set[str]) -> dict[str, dict]:
    """EDINET コードリスト → 非上場の内国法人で、東証33業種に当てはまる会社。listed は上場企業の証券コード。"""
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        lines = z.read(z.namelist()[0]).decode("cp932").splitlines()[1:]  # 1行目はダウンロード日
    out = {}
    for r in csv.DictReader(lines):
        code = next((v for k, v in r.items() if k and "コード" in k and re.fullmatch(r"E\d{5}", v or "")), None)
        ind = (r.get("提出者業種") or "").strip()
        sec = V.SECTOR_BY_NAME.get(ind) or next((k for k, v in V.SECTORS.items() if ind and (v.startswith(ind) or ind.startswith(v))), None)
        if not code or not sec or r.get("上場区分") == "上場" or (r.get("証券コード") or "").strip()[:4] in listed - {""}:
            continue
        if not (r.get("提出者種別") or "").startswith("内国法人"):
            continue
        name = r["提出者名"].strip()
        out[code] = {"name": re.sub(r"株式会社", "", name).strip(" 　"), "full": name, "sector": sec,
                     "place": (r.get("所在地") or "").strip(), "corp": (r.get("提出者法人番号") or "").strip()}
    return out


def scan(st: dict, backfill_days: int):
    """提出書類の一覧から、名簿の会社の最新の有報・半期報告書を記録する。"""
    cos, docs, today = st["companies"], st.setdefault("docs", {}), dt.date.today()
    last = st.get("scanned_until") if st.get("scan_v") == SCAN_V else None
    st["scan_v"] = SCAN_V
    day = dt.date.fromisoformat(last) + dt.timedelta(days=1) if last else today - dt.timedelta(days=backfill_days)
    while day <= today:
        for d in F.edinet_list(day):
            code, t = d.get("edinetCode"), d.get("docTypeCode")
            # ordinanceCode 010 = 企業内容等の開示（投資信託・資産流動化などの報告書を除く）
            if code not in cos or t not in ("120", "160") or d.get("ordinanceCode") != "010":
                continue
            if d.get("withdrawalStatus") not in (None, "0") or d.get("csvFlag") != "1":
                continue
            slot, sub = docs.setdefault(code, {}), d.get("submitDateTime") or ""
            cur = slot.get(t)
            if not cur or (sub >= cur["submitted"] and d["docID"] != cur["doc"]):
                slot[t] = {"doc": d["docID"], "submitted": sub, "desc": d.get("docDescription"), "done": False}
            if t == "120" and slot[t]["doc"] == d["docID"]:  # 提出したときに証券コードがあった = そのときは上場していた
                slot[t]["sec"] = (d.get("secCode") or "")[:4]
        st["scanned_until"] = min(day, today - dt.timedelta(days=1)).isoformat()  # 当日分は提出が続くので次回もう一度見る
        time.sleep(0.2)
        day += dt.timedelta(days=1)


def read_docs(st: dict, deadline: float):
    docs = st["docs"]
    todo = [(c, t) for t in ("120", "160") for c in docs if t in docs[c] and not docs[c][t]["done"] and "120" in docs[c]]
    log(f"[非上場] 有報を出している会社 {sum('120' in s for s in docs.values())} 社、未処理の書類 {len(todo)} 件")
    for n, (code, t) in enumerate(todo):
        if time.time() > deadline:
            log(f"[非上場] 時間切れ。残り {len(todo) - n} 件は次回")
            return
        meta, cid = docs[code][t], f"JP_{code}"
        filed, url = meta["submitted"][:10], DOC_URL + meta["doc"]
        try:
            out, texts, dei = F.jp_parse_doc(F.edinet_csv_rows(meta["doc"]), t)
        except Exception as e:  # noqa: BLE001
            log(f"[非上場] {code} {meta['doc']} 失敗: {e}")
            meta["fail"] = meta.get("fail", 0) + 1
            meta["done"] = meta["fail"] >= 3
            continue
        p = U / "co" / f"{cid}.json"
        store = F.read_json(p, {})
        V.merge(store, out, filed)
        store["name_en"] = dei.get("FilerNameInEnglishDEI") or store.get("name_en")
        store["accounting"] = dei.get("AccountingStandardsDEI") or store.get("accounting")
        V.add_src(store, {"doc": meta["doc"], "desc": meta.get("desc"), "filed": filed, "url": url})
        F.write_json(p, store, compact=True)
        if texts:
            V.write_excerpt(cid, texts.get("business", ""), [texts.get(k, "") for k in ("policy", "mdna", "rnd", "sustainability", "business")],
                            {"doc": meta["doc"], "filed": filed, "desc": meta.get("desc"), "url": url}, "jp")
        meta["done"] = True
        if n % 100 == 99:
            log(f"[非上場] {n + 1} 件処理")
            F.write_json(STATE, st, compact=True)
        time.sleep(0.3)


def read_extra(st: dict, deadline: float):
    """関係会社・大株主と事業セグメント。読んだ書類は読み直さない。"""
    for name, folder, ver, fn in (("関係会社", "rel", R.REL_V, R.jp_relations), ("セグメント", "seg", S.SEG_V, S.jp_segments)):
        n = 0
        for code, slot in st["docs"].items():
            d = slot.get("120")
            if not d:
                continue
            p = U / folder / f"JP_{code}.json"
            old = F.read_json(p, {}) or {}
            if old.get("doc") == d["doc"] and old.get("v") == ver:
                continue
            if time.time() > deadline:
                log(f"[非上場] {name} 時間切れ。続きは次回")
                return
            try:
                r = fn(d["doc"], False)
            except Exception as e:  # noqa: BLE001
                log(f"[非上場] {name} {code} {d['doc']} 失敗: {e}")
                continue
            F.write_json(p, {"v": ver, "doc": d["doc"], "filed": d["submitted"][:10], "url": DOC_URL + d["doc"], **(r or {"items": []})}, compact=True)
            n += 1
            time.sleep(0.3)
        log(f"[非上場] {name} 今回 {n} 社")


# ============================================================== 画面用

def sector_pbr() -> dict[str, float]:
    """業種ごとの、上場企業（日本）の PBR の中央値。"""
    ma = F.read_json(U / "ma.json", {})
    f, by = {k: i for i, k in enumerate(ma["fields"])}, {}
    for r in ma["companies"]:
        if r[0].startswith("JP_") and (r[f["eq"]] or 0) > 0 and r[f["cap"]]:
            by.setdefault(r[f["sec"]], []).append(r[f["cap"]] / r[f["eq"]])
    return {k: round(statistics.median(v), 3) for k, v in by.items() if len(v) >= MIN_PEERS}


def parent_name(rel: dict, own: dict[str, float], listed: dict[str, str]) -> str | None:
    """親会社の名前。上場企業 → 過半数を持つ会社 → 「関係会社の状況」の順。表の崩れで社名でないものが入ることがあるので除く。"""
    hid = max(own, key=own.get, default=None)
    if hid and own[hid] > 0.5:
        return listed[hid]
    big = next((h["name"] for h in rel.get("shareholders") or [] if h.get("kind") == "company" and (h.get("ratio") or 0) > 0.5), None)
    for nm in [big, *(a["name"] for a in rel.get("affiliates", []) if a["kind"] == "parent")]:
        nm = re.sub(r"^[（(〔]親会社[）)〕]|代表取締役.*|[\s　]+(東京都|[，．]).*", "", nm or "").strip(" 　")
        if len(nm) >= 2 and not re.fullmatch(r"[〔（(]?親会社[〕）)]?|[\d.,%％\s]+", nm) and "役員の兼任" not in nm:
            return nm[:40]
    return None


# 値段を見積もらない会社（M&A の画面にも出さない）。理由は会社ページに出す
GOLF = re.compile(r"ゴルフ|カントリー|カンツリー")


def no_price(c: dict, s: dict, rel: dict, delisted: bool, text: str, pbr: dict) -> str | None:
    if delisted:
        return "最近まで上場していた会社です。株主の欄は上場していたときのものなので、値段は見積もりません"
    if "相互会社" in c["full"]:
        return "相互会社で、株式がありません"
    if sum(h.get("ratio") or 0 for h in rel.get("shareholders") or [] if re.search(r"大臣|財務省", h["name"])) > 1 / 3:
        return "国が大株主の会社なので、値段は見積もりません"
    if s["revenue"] < 1e10 and (GOLF.search(c["name"]) or len(GOLF.findall(text)) >= 2):
        return "会員が株主になっていることの多いゴルフ場の会社なので、値段は見積もりません"
    if (s.get("equity") or 0) <= 0:
        return "債務超過（純資産がマイナス）のため、見積もれません"
    return None if c["sector"] in pbr else "比べられる上場同業が少なく、見積もれません"


def business(sec: str, name: str, cid: str) -> dict:
    """事業の種類（onto.py と同じ言葉の辞書で、事業の説明とセグメント名から）。"""
    text = (F.read_json(U / "text" / f"{cid}.json", {}) or {}).get("business") or ""
    segs = [x for x in (F.read_json(U / "seg" / f"{cid}.json", {}) or {}).get("items") or [] if x.get("sales")]
    kinds = lambda s: [k for k, (count, _) in O.BIZ_F.items() if k != "overseas" and count(s)]  # noqa: E731
    biz = [k for k, (count, _) in O.BIZ_F.items() if count(text) >= (2 if k in O.BROAD else 1)]
    main = kinds(max(segs, key=lambda x: x["sales"])["name"]) if segs else []
    own = O.SECTOR_BIZ.get(sec)
    main = main or ([own] if own else [])
    out = {"b": sorted({*biz, *main, *(k for s in segs for k in kinds(s["name"])), *([own] if own else [])}), "mb": main}
    if sec == "2050":
        out["sub"] = O.guess_sub({"id": cid, "market": "jp", "name": name}, text, {})[0]
    return out


def step_views():
    st = F.read_json(STATE, None)
    if not st:
        return
    pbr, rows = sector_pbr(), []
    listed: dict[str, str] = {}
    names: dict[str, str | None] = {}  # 上場企業の名前 → ID（同じ名前が2社あれば使わない）
    for c in F.read_json(U / "companies.json", {"companies": []})["companies"]:
        if c["market"] == "jp":
            k = O.norm_name(c["name"])
            names[k] = None if k in names else c["id"]
            listed[c["id"]] = c["name"]
    old = (dt.date.today() - dt.timedelta(days=OLD_DAYS)).isoformat()
    last = lambda a, k: next((r[k] for r in reversed(a[-2:]) if r.get(k) is not None), None)  # noqa: E731
    for code, c in st["companies"].items():
        cid = f"JP_{code}"
        store = F.read_json(U / "co" / f"{cid}.json", None)
        if not store:
            continue
        facts = store.get("facts", {})
        fixed = V._bank_revenue(facts)
        annual, interim = F.rows_from_facts(fixed, "jp")
        a = annual[-1] if annual else {}
        # 経常収益を売上に読み替えた会社で、総資産に比べて小さすぎるものは、経常利益を取り違えている
        wrong = fixed is not facts and (a.get("revenue") or 0) < 0.005 * (a.get("total_assets") or 0)
        # 上場企業の名簿にある会社（上場をやめた直後など）は、上場企業のページに任せる
        if not annual or a["end"] < old or a.get("revenue") is None or wrong or names.get(O.norm_name(c["name"])):
            (U / "view" / f"{cid}.json").unlink(missing_ok=True)
            continue
        view = {"id": cid, "name": c["name"], "name_en": store.get("name_en"), "market": "jp", "code": "非上場", "unlisted": True, "edinet": code,
                "place": c["place"], "corp": c["corp"], "sector": c["sector"], "sector_name": V.SECTORS[c["sector"]], "segment": "有価証券報告書を提出",
                "currency": "JPY", "accounting": store.get("accounting"), "annual": annual, "interim": interim[-8:],
                "sources": [{"type": "", "desc": s.get("desc"), "filed": s.get("filed"), "url": s.get("url")} for s in store.get("src", [])]}
        F.write_json(U / "view" / f"{cid}.json", V._round(view), compact=True)
        s = {**F._summary(view), "unlisted": 1, "place": c["place"] or None, "cash": last(annual, "cash"), "ocf": last(annual, "ocf"),
             "pretax_income": last(annual, "pretax_income"), "amort": 1 if store.get("accounting") == "Japan GAAP" else 0}
        rel = F.read_json(U / "rel" / f"{cid}.json", {}) or {}
        top = rel.get("shareholders") or []
        # 株を持つ上場企業（買い手候補の「すでにある出資」）。親会社の欄と大株主の欄の大きいほうをとる
        own: dict[str, float] = {}
        for nm, x in [(a["name"], (a.get("vote") or 0) / 100) for a in rel.get("affiliates", []) if a["kind"] in ("parent", "other_related")] + [(h["name"], h.get("ratio") or 0) for h in top]:
            hid = names.get(O.norm_name(nm))
            if hid and 0 < x <= 1:
                own[hid] = max(own.get(hid, 0), round(x, 4))
        s["owners"] = sorted(own.items(), key=lambda x: -x[1]) or None
        s["parent"] = parent_name(rel, own, listed)
        # 証券コードの欄が先に消えていることもあるので、機関投資家の信託口が大株主にいるかでも見分ける
        inst = any(re.search(r"(日本マスタートラスト|日本カストディ).*信託口", h["name"]) for h in top)
        s["delisted"] = 1 if st["docs"][code]["120"].get("sec") or inst else None
        text = (F.read_json(U / "text" / f"{cid}.json", {}) or {}).get("business") or ""
        s["no_price"] = no_price(c, s, rel, bool(s["delisted"]), text, pbr)
        if not s["no_price"]:
            s["est_pbr"], s["est_cap"] = pbr[c["sector"]], s["equity"] * pbr[c["sector"]]
        s.update(business(c["sector"], c["name"], cid))
        rows.append(V._round({k: v for k, v in s.items() if v is not None}))
    rows.sort(key=lambda r: -r["revenue"])
    F.write_json(U / "unlisted.json", {"updated": dt.date.today().isoformat(), "companies": rows}, compact=True)
    log(f"[非上場] 画面 {len(rows)} 社（値段の見積もりあり {sum('est_cap' in r for r in rows)} 社、最近まで上場 {sum('delisted' in r for r in rows)} 社、親会社あり {sum('parent' in r for r in rows)} 社、"
        f"売上10〜20億円 {sum(1e9 <= r['revenue'] <= 2e9 for r in rows)} 社、20億円未満 {sum(r['revenue'] < 2e9 for r in rows)} 社）")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 60))
    ap.add_argument("--backfill-days", type=int, default=400)
    ap.add_argument("--views", action="store_true")
    a = ap.parse_args(argv)
    if not a.views:
        deadline = time.time() + a.minutes * 60
        st = F.read_json(STATE, {})
        listed = {c["code"] for c in F.read_json(U / "companies.json", {"companies": []})["companies"] if c["market"] == "jp"}
        cos = roster(F.http_get(V.EDINET_CODELIST, {"User-Agent": "Mozilla/5.0"}), listed)
        log(f"[非上場] 名簿 {len(cos)} 社")
        st["companies"] = cos
        st["docs"] = {k: v for k, v in st.get("docs", {}).items() if k in cos}
        try:
            scan(st, a.backfill_days)
            read_docs(st, deadline)
            read_extra(st, deadline)
        finally:
            # 有報を出していない会社は名簿から落として軽くする（名簿は毎回コードリストから作り直す）
            st["companies"] = {k: v for k, v in cos.items() if "120" in st["docs"].get(k, {})}
            F.write_json(STATE, st, compact=True)
    step_views()


if __name__ == "__main__":
    main()
