#!/usr/bin/env python3
"""事業セグメント（会社が開示している事業の区分ごとの売上・利益）を、年次報告書の XBRL から取り出す。

日本: EDINET の有価証券報告書の XBRL 一式（type=1）。セグメントの名前は会社が付けた日本語のラベル。
米国: SEC の 10-K の XBRL（iXBRL から EDGAR が作る *_htm.xml と *_lab.xml）。

    python scripts/segments.py                 # 全業種（建設業を先に。読んだ書類は飛ばすので、時間切れなら次回続きから）
    python scripts/segments.py --sector 2050   # 建設業だけ
    python scripts/segments.py --probe JP_1812 US_DHI   # 取り出し結果を細かくログに出す（調査用）

出力: data/u/seg/<id>.json = {"doc", "filed", "period_end", "currency", "unit", "revenue_label", "profit_label",
       "items": [{"name", "member", "sales", "profit"}]}
同じ書類は読み直さない（SEG_V を上げると全部読み直す）。
"""
from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import os
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402

U = F.DATA / "u"
SEG = U / "seg"
log = F.log
SEG_V = 3

XBRLI = "{http://www.xbrl.org/2003/instance}"
XBRLDI = "{http://xbrl.org/2006/xbrldi}"
LINK = "{http://www.xbrl.org/2003/linkbase}"
XLINK = "{http://www.w3.org/1999/xlink}"

# セグメントの軸（日本基準・IFRS・米国基準）
AXES = re.compile(r"^[\w-]+:(OperatingSegmentsAxis|StatementBusinessSegmentsAxis|SegmentsAxis)$")
# 合計・調整・全社などはセグメントではない
NOT_SEG = re.compile(r"^(ReportableSegments?Member|TotalReportableSegments\w*|OperatingSegmentsMember|BusinessSegmentsMember|"
                     r"SegmentsTotal\w*|AllSegments\w*|EntityWide\w*|ConsolidatedEntit\w*|TotalOf\w*|Corporate\w*|Total\w*)$|"
                     r"Reconcil|Elimination|Intersegment|Adjustment|Unallocated|ConsolidationItems", re.I)
OTHER = re.compile(r"^(OperatingSegmentsNotIncludedInReportableSegments\w*|OtherSegments?Member|AllOtherSegments?Member|OtherMember)$")
# 売上の要素（先に書いたものほど優先）。外部顧客への売上を採る
REV = [r"^(NetSales|Revenues?|OperatingRevenues?\d*|RevenueFromContractWithCustomer(Excluding|Including)AssessedTax|"
       r"RevenueFromContractsWithCustomers|NetSalesOfCompletedConstructionContracts|SegmentReportingInformationRevenue|"
       r"RevenueIFRS|NetSalesIFRS|HomebuildingRevenue|RealEstateRevenueNet)$",
       r"RevenuesFromExternalCustomers|SalesToExternalCustomers|RevenueFromExternalCustomers|ExternalCustomers"]
# 利益の要素
PROFIT = [r"SegmentProfit|SegmentIncome|ProfitLossOfReportableSegment|SegmentReportingInformationOperatingIncomeLoss",
          r"^(OperatingIncomeLoss|OperatingIncome|OperatingProfitLoss|OperatingProfit|OperatingIncomeLossIFRS|OperatingProfitLossIFRS)$",
          r"^OperatingIncomeLoss(?!Margin|Percentage|PerShare)\w*$",
          r"^(IncomeLossFromContinuingOperationsBeforeIncomeTaxes\w*|ProfitLossBeforeTax\w*|PretaxIncome)$",
          r"^(OrdinaryIncome|OrdinaryIncomeLoss)$"]
BAD = re.compile(r"Intersegment|Transactions|Asset|Liabilit|Depreciation|Amortization|Impairment|Increase|Investment|"
                 r"Capital|Interest|Expense|Cost|Tax(es)?Expense|Equity|Goodwill|Additions", re.I)
PROFIT_JA = {"SegmentProfit": "セグメント利益", "OperatingIncome": "営業利益", "OperatingProfit": "営業利益",
             "BeforeIncomeTaxes": "税引前利益", "BeforeTax": "税引前利益", "PretaxIncome": "税引前利益", "OrdinaryIncome": "経常利益"}


def local(q: str) -> str:
    return q.split("}")[-1].split(":")[-1]


def parse_labels(blobs: list[bytes], lang: str) -> dict[str, str]:
    """ラベルリンクベース → {要素の局所名: 標準ラベル}"""
    out: dict[str, str] = {}
    for blob in blobs:
        try:
            root = ET.fromstring(blob)
        except ET.ParseError:
            continue
        for ll in root.iter(f"{LINK}labelLink"):
            locs, labs, arcs = {}, {}, []
            for e in ll:
                t = e.tag
                if t == f"{LINK}loc":
                    href = e.get(f"{XLINK}href", "")
                    locs[e.get(f"{XLINK}label")] = href.split("#")[-1]
                elif t == f"{LINK}label":
                    role = e.get(f"{XLINK}role", "")
                    if role.endswith("/label") and (e.get("{http://www.w3.org/XML/1998/namespace}lang", "") or "").startswith(lang):
                        labs[e.get(f"{XLINK}label")] = (e.text or "").strip()
                elif t == f"{LINK}labelArc":
                    arcs.append((e.get(f"{XLINK}from"), e.get(f"{XLINK}to")))
            for a, b in arcs:
                if a in locs and b in labs:
                    # href の断片は「接頭辞_局所名」
                    frag = locs[a]
                    name = frag.split("_", 1)[1] if "_" in frag and not frag.startswith("_") else frag
                    out.setdefault(re.sub(r"^.*?_(?=[A-Z])", "", name), labs[b])
    return out


def parse_instance(blob: bytes, labels: dict[str, str], probe: bool = False) -> dict | None:
    root = ET.fromstring(blob)
    # セグメント軸の文脈（期間が約1年、軸の指定がセグメントだけ）
    ctx: dict[str, tuple[str, str]] = {}  # id → (member, end)
    for c in root.iter(f"{XBRLI}context"):
        mems = list(c.iter(f"{XBRLDI}explicitMember"))
        seg = [m for m in mems if AXES.search(m.get("dimension", ""))]
        rest = [m for m in mems if m not in seg]
        # 米国では「連結の調整項目の軸＝事業セグメント」と組み合わせて付けることがある
        if len(seg) != 1 or any(not (local(m.get("dimension", "")) == "ConsolidationItemsAxis" and local(m.text or "") == "OperatingSegmentsMember") for m in rest):
            continue
        mems = seg
        p = c.find(f"{XBRLI}period")
        s, e = p.find(f"{XBRLI}startDate"), p.find(f"{XBRLI}endDate")
        if s is None or e is None:
            continue
        days = (dt.date.fromisoformat(e.text.strip()[:10]) - dt.date.fromisoformat(s.text.strip()[:10])).days
        if not 340 <= days <= 380:
            continue
        ctx[c.get("id")] = ((mems[0].text or "").strip(), e.text.strip()[:10])
    if not ctx:
        return None
    end = max(v[1] for v in ctx.values())  # いちばん新しい年度
    units = {}
    for u in root.iter(f"{XBRLI}unit"):
        m = u.find(f".//{XBRLI}measure")
        if m is not None:
            units[u.get("id")] = (m.text or "").split(":")[-1]
    facts: dict[str, dict[str, float]] = {}  # 要素 → {member: 値}
    unit_of: dict[str, str | None] = {}
    for el in root:
        cref = el.get("contextRef")
        if not cref or cref not in ctx or ctx[cref][1] != end or el.get(f"{{http://www.w3.org/2001/XMLSchema-instance}}nil") == "true":
            continue
        try:
            v = float((el.text or "").strip())
        except ValueError:
            continue
        name = local(el.tag)
        facts.setdefault(name, {})[ctx[cref][0]] = v
        unit_of[name] = units.get(el.get("unitRef"))
    if probe:
        for k, d in facts.items():
            log(f"[調査] {k}: " + ", ".join(f"{local(m)}={v:,.0f}" for m, v in list(d.items())[:8]))

    def pick(pats):
        for pat in pats:
            cands = [(k, d) for k, d in facts.items() if re.search(pat, k) and not BAD.search(re.sub(pat, "", k))]
            cands = [(k, {m: v for m, v in d.items() if not NOT_SEG.search(local(m))}) for k, d in cands]
            cands = [(k, d) for k, d in cands if len(d) >= 1]
            if cands:
                return max(cands, key=lambda x: (len(x[1]), sum(abs(v) for v in x[1].values())))
        return None, {}

    rk, rev = pick(REV)
    pk, prof = pick(PROFIT)
    members = list(rev) or list(prof)
    if not members:
        return None

    def name_of(m: str) -> str:
        ln = re.sub(r"^.*_", "", local(m))
        if OTHER.match(ln):
            return "その他"
        if ln in labels:
            name = re.sub(r"\s*\[(member|メンバー)\]$", "", labels[ln], flags=re.I).replace("（報告セグメント）", "")
            name = re.sub(r"\s+(Reportable\s+)?(Operating\s+)?Segment$", "", name.strip().rstrip("."), flags=re.I)
            return "その他" if name.lower() in ("other", "all other", "corporate and other") else name
        if ln in ("OtherMember",):
            return "その他"
        base = re.sub(r"(Reportable)?(Operating)?(Business)?Segments?Member$|Member$", "", ln)
        return re.sub(r"(?<=[a-z])(?=[A-Z])", " ", base).strip() or ln

    items = [{"name": name_of(m), "member": local(m), "sales": rev.get(m), "profit": prof.get(m)} for m in members]
    items = [x for x in items if x["sales"] is not None or x["profit"] is not None]
    items.sort(key=lambda x: -(x["sales"] or 0))
    cur = unit_of.get(rk or pk)
    plabel = next((ja for k, ja in PROFIT_JA.items() if pk and k in pk), "利益")
    return {"period_end": end, "currency": cur, "revenue_label": rk, "profit_label": plabel, "profit_element": pk, "items": items}


# ---------------------------------------------------------------- 日本
def jp_segments(doc: str, probe: bool) -> dict | None:
    q = urllib.parse.urlencode({"type": 1, "Subscription-Key": F.edinet_key()})
    blob = F.http_get(f"{F.EDINET}/documents/{doc}?{q}", timeout=180)
    if not blob.startswith(b"PK"):
        raise RuntimeError(f"XBRL を取得できません: {blob[:120]!r}")
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        names = z.namelist()
        inst = [n for n in names if "PublicDoc/" in n and n.endswith(".xbrl") and "/jpcrp" in n]
        labs = [z.read(n) for n in names if "PublicDoc/" in n and n.endswith("_lab.xml")]
        if not inst:
            return None
        return parse_instance(z.read(inst[0]), parse_labels(labs, "ja"), probe)


# ---------------------------------------------------------------- 米国
def us_segments(url: str, probe: bool) -> dict | None:
    folder = url.rsplit("/", 1)[0]
    idx = F.sec_json(folder + "/index.json")
    files = [f["name"] for f in idx["directory"]["item"]]
    inst = next((f for f in files if f.endswith("_htm.xml")), None)
    if not inst:
        return None
    lab = next((f for f in files if f.endswith("_lab.xml")), None)
    blob = F.http_get(f"{folder}/{inst}", F.sec_headers(), timeout=120)
    time.sleep(0.15)
    labels = parse_labels([F.http_get(f"{folder}/{lab}", F.sec_headers(), timeout=120)], "en") if lab else {}
    time.sleep(0.15)
    return parse_instance(blob, labels, probe)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--sector", default="all", help="東証33業種コード（カンマ区切り）か all")
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 120))
    ap.add_argument("--probe", nargs="*", help="会社ID（JP_1812 など）を指定して、取り出しの中身をログに出す")
    a = ap.parse_args(argv)
    deadline = time.time() + a.minutes * 60
    comp = F.read_json(U / "companies.json", None)
    st = F.read_json(U / "state.json", {})
    secs = None if a.sector == "all" else set(a.sector.split(","))
    targets = [c for c in comp["companies"] if (a.probe and c["id"] in a.probe) or (not a.probe and (secs is None or c["sector"] in secs))]
    # 建設業を先に、あとはまだ読んでいない会社から（時間切れで止まっても、次回は続きから）
    targets.sort(key=lambda c: (c["sector"] != "2050", (SEG / f"{c['id']}.json").exists()))
    SEG.mkdir(parents=True, exist_ok=True)
    n = ok = 0
    for c in targets:
        if time.time() > deadline:
            log("[セグメント] 時間切れ。続きは次回")
            break
        p = SEG / f"{c['id']}.json"
        old = F.read_json(p, {}) or {}
        if c["market"] == "jp":
            d = ((st.get("jp_docs") or {}).get(c["code"]) or {}).get("120")
            if not d:
                continue
            doc, filed = d["doc"], d["submitted"][:10]
            url = f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{doc}"
        else:
            t = F.read_json(U / "text" / f"{c['id']}.json", {}) or {}
            if not t.get("url") or not t.get("desc", "").startswith("10-K"):
                continue
            doc, filed, url = t["doc"], t.get("filed"), t["url"]
        if not a.probe and old.get("doc") == doc and old.get("v") == SEG_V:
            continue
        try:
            r = jp_segments(doc, bool(a.probe)) if c["market"] == "jp" else us_segments(url, bool(a.probe))
        except Exception as e:  # noqa: BLE001
            log(f"[セグメント] {c['id']} {doc} 失敗: {e}")
            continue
        n += 1
        out = {"v": SEG_V, "doc": doc, "filed": filed, "url": url, **(r or {"items": []})}
        if r and len(r["items"]) >= 1:
            ok += 1
        if a.probe:
            log(f"[調査] {c['id']} → " + json.dumps(out, ensure_ascii=False)[:1500])
        F.write_json(p, out, compact=True)
        if c["market"] == "jp":
            time.sleep(0.3)
    log(f"[セグメント] 今回 {n} 社を読み、{ok} 社でセグメントを取り出した")


if __name__ == "__main__":
    main()
