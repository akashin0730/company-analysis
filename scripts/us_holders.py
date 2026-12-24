#!/usr/bin/env python3
"""米国の会社の大株主（機関投資家）を、SEC の Form 13F データセットからまとめて取り出す。

13F は、米国株などを1億ドル以上運用する機関投資家が、四半期ごとに保有株を届け出る書類。SEC が3か月分ずつ1つの zip にしているので、
2つ（今期と前期）を読めば全社の大株主と、その増減が分かる。会社ごとに書類を読む必要はない。

- 13F は銘柄を CUSIP で書くので、SEC の「Fails-to-Deliver」（CUSIP と銘柄記号が並ぶ公開データ）で銘柄記号に直す
- 割合の分母は 時価総額÷株価（一覧用の要約）。どちらかが無い会社と、合計が不自然に大きい会社は出さない
- 載らないもの: 創業者・役員・事業会社の持ち株、13F の対象外の投資家、空売り。オプション（PUT/CALL）は数えない

    python scripts/us_holders.py            # 新しい四半期のデータが出ていれば作り直す
    python scripts/us_holders.py --force    # 出ていなくても作り直す

出力: data/u/holders/<id>.json = {"v", "period", "prev", "n": 保有する機関の数, "total": 機関の合計の割合,
  "shareholders": [{"name", "shares", "ratio", "prev": 前期の割合（新しく持ったときは0。比べられないときは無い）, "act"?: 物言う株主の呼び名}],
  "moves": [{"name", "before", "after"}]（0.5ポイント以上の増減、大きい順。両方の期に同じ範囲で届け出た運用会社だけ）, "acts": [{"name", "label", "ratio", "prev"}]}
  _meta.json = {"v", "sets": [読んだ zip], "period", "prev", "n": 会社数}
"""
from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import io
import json
import re
import sys
import tempfile
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402

U = F.DATA / "u"
OUT = U / "holders"
log = F.log
V = 2
SETS_URL = "https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets"
FTD_URL = "https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data"
FTD_FILES = 6
CLASS_X = {"BRK-A": 1500}  # A株1株＝B株1500株。時価総額÷株価の分母は B株換算
NOT_COMMON = re.compile(r"\b(PFD|PREF\w*|WARR\w*|WTS?|UNITS?|RIGHTS?|RTS?|NOTES?|DEB\w*|BONDS?|CONV\w*)\b|%")
MOVE = 0.005
ACT_MIN = 0.005  # 物言う株主として出す最低の割合（個人の資産も預かる会社が少しずつ持つ分を拾わない）

# 物言う株主（アクティビスト）として報道で知られる投資会社。名前の一部で見る（大文字）
ACTIVISTS = [
    ("エリオット", r"ELLIOTT INVESTMENT"), ("スターボード・バリュー", r"STARBOARD VALUE"), ("サード・ポイント", r"THIRD POINT"),
    ("アイカーン", r"\bICAHN\b"), ("トライアン", r"TRIAN FUND"), ("パーシング・スクエア", r"PERSHING SQUARE"), ("バリューアクト", r"VALUEACT"),
    ("ジャナ・パートナーズ", r"\bJANA PARTNERS"), ("コーベックス", r"CORVEX"), ("アンコラ", r"ANCORA"), ("エンゲージド・キャピタル", r"ENGAGED CAPITAL"),
    ("エンジン・キャピタル", r"ENGINE CAPITAL"), ("レギオン・パートナーズ", r"LEGION PARTNERS"), ("ランド＆ビルディングス", r"LAND & BUILDINGS"),
    ("サチェム・ヘッド", r"SACHEM HEAD"), ("マントル・リッジ", r"MANTLE RIDGE"), ("ポリタン", r"POLITAN CAPITAL"), ("アイレニック", r"IRENIC"),
    ("インパクティブ", r"IMPACTIVE"), ("キメリッジ", r"KIMMERIDGE"), ("バリントン", r"BARINGTON"), ("マセラム", r"MACELLUM"), ("HGボーラ", r"HG VORA"),
    ("カロネード", r"CARRONADE"), ("オアシス", r"OASIS MANAGEMENT"), ("セビアン", r"CEVIAN"),
]
ACT_RE = [(lbl, re.compile(p)) for lbl, p in ACTIVISTS]


def act_label(name: str) -> str | None:
    return next((lbl for lbl, r in ACT_RE if r.search(name.upper())), None)


def date(s: str) -> str:
    """30-SEP-2026 → 2026-09-30"""
    return dt.datetime.strptime(s.strip().title(), "%d-%b-%Y").date().isoformat()


def links(url: str, pat: str) -> list[str]:
    page = F.http_get(url, F.sec_headers()).decode("utf-8", "replace")
    out = []
    for h in re.findall(r'href="([^"]+)"', page):
        if re.search(pat, h) and h not in out:
            out.append(h)
    return ["https://www.sec.gov" + h if h.startswith("/") else h for h in out]


def set_end(url: str) -> str:
    """zip の名前の後ろの日付（…-30nov2026_form13f.zip）を並べ替えに使う"""
    m = re.search(r"-(\d{2})([a-z]{3})(\d{4})_form13f", url, re.I)
    return date("-".join(m.groups())) if m else ""


def rows(z: zipfile.ZipFile, name: str):
    f = next(n for n in z.namelist() if n.upper().endswith(name + ".TSV"))
    return csv.DictReader(io.TextIOWrapper(z.open(f), encoding="utf-8", errors="replace"), delimiter="\t", quoting=csv.QUOTE_NONE)


def cusip_map(comp: list[dict]) -> dict[str, tuple[str, float]]:
    """CUSIP → (会社ID, 株数の倍率)。同じ会社の普通株の種類（A株・B株）は1社にまとめる"""
    by_cik = {c["cik"]: c["id"] for c in comp if c["market"] == "us" and c.get("cik")}
    sym = {}
    d = json.loads(F.http_get("https://www.sec.gov/files/company_tickers_exchange.json", F.sec_headers()))
    ic, it = d["fields"].index("cik"), d["fields"].index("ticker")
    for r in d["data"]:
        t = (r[it] or "").upper()
        if r[ic] in by_cik and not re.search(r"-(P|W|U|R)", t):  # 優先株・新株予約権・ユニットを除く
            sym[re.sub(r"[^A-Z0-9]", "", t)] = (by_cik[r[ic]], CLASS_X.get(t, 1))
    out = {}
    for u in links(FTD_URL, r"cnsfails\d{6}[ab]\.zip$")[:FTD_FILES]:  # 新しい順に並んでいる
        z = zipfile.ZipFile(io.BytesIO(F.http_get(u, F.sec_headers())))
        for line in z.read(z.namelist()[0]).decode("latin-1").splitlines()[1:]:
            p = line.split("|")
            hit = len(p) >= 3 and sym.get(re.sub(r"[^A-Z0-9]", "", p[2].upper()))
            if hit:
                out.setdefault(p[1].strip().upper(), hit)
    log(f"[米国の大株主] CUSIP {len(out)} 件、{len({v[0] for v in out.values()})} 社")
    return out


def read_set(z: zipfile.ZipFile, cus: dict) -> tuple[str, dict[str, dict[str, float]], dict[str, str]]:
    """1つの zip → (基準日, {会社ID: {運用会社のCIK: 株数}}, {CIK: 名前})"""
    sub = {r["ACCESSION_NUMBER"]: r for r in rows(z, "SUBMISSION") if r["SUBMISSIONTYPE"].startswith("13F-HR")}
    period = collections.Counter(r["PERIODOFREPORT"] for r in sub.values()).most_common(1)[0][0]
    cover = {r["ACCESSION_NUMBER"]: r for r in rows(z, "COVERPAGE")}
    by = collections.defaultdict(list)
    for a, r in sub.items():
        if r["PERIODOFREPORT"] == period:
            c = cover.get(a, {})
            by[r["CIK"].lstrip("0")].append((date(r["FILING_DATE"]), int(c.get("AMENDMENTNO") or 0), a, "NEW" in (c.get("AMENDMENTTYPE") or "").upper()))
    use, names = {}, {}
    for cik, L in by.items():
        L.sort()
        full = [i for i, x in enumerate(L) if not x[3]]  # 最後の「全部の届出」と、その後の「追加分」だけを使う
        for x in L[full[-1] if full else 0:]:
            use[x[2]] = cik
        names[cik] = (cover.get(L[-1][2], {}).get("FILINGMANAGER_NAME") or "").strip()
    hold = collections.defaultdict(lambda: collections.defaultdict(float))
    for r in rows(z, "INFOTABLE"):
        cik, hit = use.get(r["ACCESSION_NUMBER"]), cus.get((r["CUSIP"] or "").strip().upper())
        if not cik or not hit or r["SSHPRNAMTTYPE"] != "SH" or (r["PUTCALL"] or "").strip() or NOT_COMMON.search((r["TITLEOFCLASS"] or "").upper()):
            continue
        hold[hit[0]][cik] += float(r["SSHPRNAMT"] or 0) * hit[1]
    return date(period), hold, names


def breaks(now: dict, old: dict, nn: dict, on: dict, shares: dict) -> set[str]:
    """前期と比べてはいけない運用会社。どちらかの期に届出そのものが無い（提出の遅れ・新設）か、
    届け出る範囲が変わった（グループの届出を1つにまとめた・分けた）もの。持ち株が急に消えた・増えたように見えてしまう"""
    tot = [collections.Counter(), collections.Counter()]
    cnt = [collections.Counter(), collections.Counter()]
    for i, hold in enumerate((now, old)):
        for cid, H in hold.items():
            if shares.get(cid):
                for k, x in H.items():
                    tot[i][k] += min(1, x / shares[cid])
                    cnt[i][k] += 1
    out = {*nn} ^ {*on}
    for k in {*nn} & {*on}:
        if max(cnt[0][k], cnt[1][k]) >= 200 and not 0.7 < (tot[0][k] + 1e-9) / (tot[1][k] + 1e-9) < 1.43:
            out.add(k)
    return out


def build(cid: str, now: dict, old: dict, names: dict, shares: float, period: str, prev: str, skip: set = frozenset()) -> dict | None:
    tot = sum(now.values()) / shares
    if not now or tot > 1.3:  # 分母の株数が合っていない（株式分割の途中・種類株・預託証券など）
        return None
    rt = lambda d, k: round(d.get(k, 0) / shares, 5)
    nm = lambda k: names.get(k) or k
    top = sorted(now, key=now.get, reverse=True)
    keep = top[:10]
    H = [{"name": nm(k), "shares": int(now[k]), "ratio": rt(now, k), **({} if k in skip else {"prev": rt(old, k)}), **({"act": act_label(nm(k))} if act_label(nm(k)) else {})} for k in keep]
    # 前期の合計が大きくずれる会社（この間の株式分割など）は、増減を出さない
    ok = bool(old) and 0.67 < sum(old.values()) / max(1, sum(now.values())) < 1.5
    mv = sorted((k for k in {*now, *old} - skip if abs(rt(now, k) - rt(old, k)) >= MOVE), key=lambda k: -abs(rt(now, k) - rt(old, k))) if ok else []
    if not ok:
        for h in H:
            h.pop("prev", None)
    acts = [k for k in top if act_label(nm(k)) and rt(now, k) >= ACT_MIN]
    return {"v": V, "period": period, "prev": prev if ok else None, "n": len(now), "total": round(tot, 4), "shareholders": H,
            "moves": [{"name": nm(k), "before": rt(old, k), "after": rt(now, k)} for k in mv[:6]],
            "acts": [{"name": nm(k), "label": act_label(nm(k)), "ratio": rt(now, k), **({"prev": rt(old, k)} if ok and k not in skip else {})} for k in acts[:4]]}


def share_counts() -> dict[str, float]:
    out = {}
    for p in (U / "sector").glob("*.json"):
        for c in F.read_json(p, {}).get("companies", []):
            if c["market"] == "us" and c.get("market_cap") and c.get("price"):
                out[c["id"]] = c["market_cap"] / c["price"]
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)
    sets = sorted(links(SETS_URL, r"_form13f\.zip$"), key=set_end, reverse=True)[:2]
    if len(sets) < 2 or not all(map(set_end, sets)):
        raise SystemExit(f"[米国の大株主] 13F の zip を見つけられない: {sets}")
    meta = F.read_json(OUT / "_meta.json", {}) or {}
    if not a.force and meta.get("sets") == sets and meta.get("v") == V:
        return log("[米国の大株主] 新しい四半期のデータはまだ無い")
    shares = share_counts()
    cus = cusip_map(F.read_json(U / "companies.json", {})["companies"])
    got = []
    for u in sets:
        with tempfile.TemporaryFile() as f:
            f.write(F.http_get(u, F.sec_headers(), timeout=600))
            got.append(read_set(zipfile.ZipFile(f), cus))
        log(f"[米国の大株主] {u.rsplit('/', 1)[-1]}: 基準日 {got[-1][0]}、{len(got[-1][1])} 社")
    (period, now, nn), (prev, old, on) = got
    skip = breaks(now, old, nn, on, shares)
    log(f"[米国の大株主] 前期と比べない運用会社 {len(skip)}: " + "、".join(sorted((nn.get(k) or on.get(k)) for k in {*nn} & {*on} & skip)[:40]))
    n = big = 0
    for cid, H in now.items():
        r = build(cid, H, old.get(cid, {}), {**on, **nn}, shares[cid], period, prev, skip) if shares.get(cid) else None
        if r:
            F.write_json(OUT / f"{cid}.json", r, compact=True)
            n += 1
        else:
            (OUT / f"{cid}.json").unlink(missing_ok=True)
            big += bool(shares.get(cid))
    if n < 1000:
        raise SystemExit(f"[米国の大株主] {n} 社しか作れなかった。資料の形が変わった可能性がある")
    F.write_json(OUT / "_meta.json", {"v": V, "sets": sets, "period": period, "prev": prev, "n": n})
    log(f"[米国の大株主] {n} 社（株数が合わず見送り {big} 社、株価か株数が無い {len(now) - n - big} 社）")


if __name__ == "__main__":
    main()
