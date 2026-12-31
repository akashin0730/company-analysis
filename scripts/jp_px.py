#!/usr/bin/env python3
"""日本の上場企業の決算期末の株価を、有価証券報告書だけから出す（株価サイトは使わない）。

有報に期末の株価そのものは載らないので、「主要な経営指標等の推移」から計算する。
  per  PER × 1株利益。PER と1株利益は、連結どうし・提出会社どうしの組で掛ける
  tsr  赤字などで PER が無い期は、直前に株価が分かる期の値に、株主総利回り（配当込みの値上がり率）の伸びを掛ける
  mid  どちらも無ければ、その期の最高株価と最低株価の間（幾何平均）
tsr は、最高・最低株価の幅に収まるときだけ使う。

data/u/jp_px.json = {証券コード: {doc, end, c: 連結の [PER, 1株利益] を新しい期から, n: 提出会社の同じもの, t: 株主総利回り, hl: 最高・最低株価の行}}
書類が変わった会社だけ読み直す。universe.py の step_prices() が price() で株価にして data/u/prices.json に入れる。
"""
from __future__ import annotations

import datetime as dt
import math
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402

OUT = F.DATA / "u" / "jp_px.json"
YEAR = re.compile(r"^(Current|Prior(\d))Year(Duration|Instant)(_NonConsolidatedMember)?$")
PER, EPS = re.compile(r"^PriceEarningsRatio\w*SummaryOfBusinessResults$"), re.compile(r"^BasicEarnings(Loss)?PerShare\w*SummaryOfBusinessResults$")


def extract(rows: list[dict]) -> dict | None:
    """有報の CSV の行 → 株価の計算に使う数字だけ"""
    out = {"end": None, "c": [[None, None] for _ in range(5)], "n": [[None, None] for _ in range(5)], "t": [None] * 5, "hl": None}
    for r in rows:
        name, v = r["要素ID"].split(":")[-1], r["値"] or ""
        if name == "CurrentFiscalYearEndDateDEI":
            out["end"] = v
        elif name == "BusinessResultsOfReportingCompanyTextBlock":
            m = re.search(r"最高株価.{0,400}", unicodedata.normalize("NFKC", re.sub(r"\s+", "", v)))
            out["hl"] = m and re.split(r"\(注|注\)|注1", m[0])[0][:260]
        m = YEAR.match(r.get("コンテキストID") or "")
        if not m or int(m[2] or 0) > 4:
            continue
        i, x = int(m[2] or 0), F._num(v)
        if x is None:
            continue
        if name.startswith("TotalShareholderReturn"):
            out["t"][i] = x
        elif PER.match(name) or EPS.match(name) and (r.get("ユニットID") or "").upper().startswith("JPY"):
            slot = out["n" if m[4] else "c"][i]
            k = 0 if PER.match(name) else 1
            slot[k] = slot[k] if slot[k] is not None else x
    return out if out["end"] else None


def splits(s: str, n: int) -> list[list[float]]:
    """数字がつながった「1,5451,2207491,069.51,068.5」を n 個の数に分ける、すべての分け方"""
    num = re.compile(r"[1-9]\d{0,2}(?:,\d{3})+(?:\.\d{1,2})?|[1-9]\d{0,2}(?:\.\d{1,2})?" if "," in s else r"[1-9]\d{0,3}(?:\.\d{1,2})?")
    out: list[list[float]] = []

    def go(p: int, got: list[float]):
        if len(out) > 3000:
            return
        if len(got) == n:
            if p == len(s):
                out.append(got)
            return
        for e in range(p + 1, min(len(s), p + 10) + 1):
            if num.fullmatch(s, p, e):
                go(e, got + [float(s[p:e].replace(",", ""))])
    go(0, [])
    return out


def high_low(hl: str | None) -> tuple[float, float] | None:
    """その期の (最高株価, 最低株価)。年ごとの数字がつながっているので、値の動きがいちばん小さい分け方を選ぶ。
    株式分割で分割前と後の値を並べている会社（カッコや※□の印が付く）は、どちらの値か決められないので None。"""
    m = re.match(r"最高株価(?:\(普通株式\))?(?:\(円\)|円)?(.*?)最低株価(?:\(普通株式\))?(?:\(円\)|円|〃)?([^最]*)", hl or "")
    if not m:
        return None
    dash, (a, b) = r"[―－—\-‐ー−─]+", m.groups()
    blank = lambda x: len(re.findall(r"[―－—\-‐ー−─]", x))  # noqa: E731
    na, nb = blank(a), blank(b)
    a, b = re.sub(dash, "", a), re.sub(dash, "", b)
    if not re.fullmatch(r"[\d,.]+", a) or not re.fullmatch(r"[\d,.]+", b):
        return None
    jump = lambda L: sum(abs(math.log(y / x)) for x, y in zip(L, L[1:]))  # noqa: E731
    # 横線は、上場前などで値が無い年。線の数が高値と安値で違うときや、線を2つ重ねて書く会社では年数を決め打ちしない
    want = [5 - na] if na == nb and 0 < na < 5 else []
    for ns in ([want] if want else []) + ([[1, 2, 3, 4]] if na else [[5, 6], [4, 3, 2, 1]]):  # 決算期を変えた会社は6期分
        best = None
        for n in ns:
            H, W = sorted(splits(a, n), key=jump)[:200], sorted(splits(b, n), key=jump)[:200]
            for h in H:
                for w in W:
                    if all(x >= y for x, y in zip(h, w)):
                        c = (jump(h) + jump(w) + sum(math.log(x / y) for x, y in zip(h, w))) / n
                        if best is None or c < best[0]:
                            best = (c, h[-1], w[-1])
        if best:
            return best[1], best[2]
    return None


def price(r: dict) -> tuple[float, str, float | None] | None:
    """(期末の株価, 出し方, 連結の1株利益)"""
    hl = high_low(r.get("hl"))
    ok = lambda x: hl and hl[1] * 0.97 <= x <= hl[0] * 1.03  # noqa: E731
    pair = lambda i, k: r[k][i][0] * r[k][i][1] if r[k][i][0] and r[k][i][1] and r[k][i][1] > 0 and r[k][i][0] > 0 else None  # noqa: E731
    eps = r["c"][0][1] if r["c"][0][1] is not None else r["n"][0][1]
    x = [p for p in (pair(0, "c"), pair(0, "n")) if p]
    if x:  # 連結と提出会社の値が食い違うときは、最高・最低株価の幅に入る方
        return (x[1] if len(x) == 2 and not ok(x[0]) and ok(x[1]) else x[0]), "per", eps
    if r["t"][0]:
        for i in range(1, 5):
            q = pair(i, "c") or pair(i, "n")
            if q and r["t"][i]:
                x = q * r["t"][0] / r["t"][i]
                if ok(x) or not hl and i <= 2:
                    return x, "tsr", eps
    return (math.sqrt(hl[0] * hl[1]), "mid", eps) if hl else None


def collect(docs: dict[str, dict], minutes: float) -> dict:
    """docs = {証券コード: 最新の有報}。読んでいない書類だけ取りに行く"""
    got = F.read_json(OUT, {}) or {}
    todo = [(c, d["doc"]) for c, d in docs.items() if got.get(c, {}).get("doc") != d["doc"]]
    end, n, bad = time.time() + minutes * 60, 0, 0

    def one(t):
        if time.time() > end:
            return t, None, "時間切れ"
        try:
            time.sleep(0.3)
            return t, extract(F.edinet_csv_rows(t[1])), None
        except Exception as e:
            return t, None, str(e)
    with ThreadPoolExecutor(2) as ex:
        for (c, doc), x, err in ex.map(one, todo):
            if x:
                got[c] = {"doc": doc, **x}
                n += 1
            else:
                bad += 1
                if bad <= 10:
                    F.log(f"[日本の株価] {c} {doc} 読めず: {err}")
            if (n + bad) % 300 == 0:
                F.log(f"[日本の株価] {n + bad}/{len(todo)}")
                F.write_json(OUT, got, compact=True)
    F.write_json(OUT, dict(sorted(got.items())), compact=True)
    F.log(f"[日本の株価] 有報 {n} 件を読んだ（読めず {bad}）、合計 {len(got)} 社")
    return got


if __name__ == "__main__":
    for h in ("最高株価(円)1,5451,2207491,069.51,068.5最低株価(円)957576466612.1695", "最高株価(円)1,2951,0601,058720541最低株価(円)691639664393381",
              "最高株価(円)---1,5811,500最低株価(円)---513575", "最高株価(円)4538524130最低株価(円)3122303121"):
        print(high_low(h))
