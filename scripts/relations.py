#!/usr/bin/env python3
"""会社どうしのつながり（親子会社・関係会社・大株主）を年次報告書から取り出す。

日本: 有価証券報告書の XBRL 一式（EDINET type=1）
  - 「関係会社の状況」の表（親会社・連結子会社・持分法適用関連会社・その他の関係会社、議決権の割合、主な事業）
  - 「大株主の状況」（XBRL で上位10位まで名前・株数・割合が付いている）
米国: 10-K の Exhibit 21（子会社の一覧。名前と設立地だけ）

    python scripts/relations.py --minutes 240        # 全社（建設業を先に、まだ読んでいない会社から）
    python scripts/relations.py --probe JP_1812 JP_1925 US_DHI   # 取り出し結果をログに出す（調査用）

出力: data/u/rel/<id>.json = {"v", "doc", "filed", "url",
  "affiliates": [{"name", "kind": parent|subsidiary|associate|other_related, "vote", "business", "listed"?}],
  "shareholders": [{"rank", "name", "shares", "ratio", "kind": trust|company|person|other}]}
会社名の上場企業への突き合わせ（listed）は onto.py が行う。
"""
from __future__ import annotations

import argparse
import html
import io
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from html.parser import HTMLParser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import holders as H  # noqa: E402

U = F.DATA / "u"
REL = U / "rel"
log = F.log
REL_V = 2

KINDS = [  # 見出しの言葉 → 種類（先に書いたものほど優先）
    (r"親会社", "parent"),
    (r"その他の関係会社", "other_related"),
    (r"持分法(適用)?(関連|会社)|関連会社", "associate"),
    (r"子会社", "subsidiary"),
]


class _Rows(HTMLParser):
    """表の行（セルの文字の並び）と、表の外の文（見出し）を、出てくる順に集める。"""

    def __init__(self):
        super().__init__()
        self.items: list[tuple[str, object]] = []
        self.row: list[str] | None = None
        self.cell: list[str] | None = None
        self.text: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self._flush_text()
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.cell = []
        elif tag in ("br",) and self.cell is not None:
            self.cell.append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.row is not None and self.cell is not None:
            self.row.append(clean("".join(self.cell)))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            if any(self.row):
                self.items.append(("row", self.row))
            self.row = None
        elif tag in ("p", "div", "h1", "h2", "h3", "h4", "h5") and self.row is None:
            self._flush_text()

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)
        elif self.row is None:
            self.text.append(data)

    def _flush_text(self):
        t = clean("".join(self.text))
        if t:
            self.items.append(("text", t))
        self.text = []


def clean(s: str) -> str:
    s = html.unescape(s).replace("\xa0", " ").replace("　", " ")
    return re.sub(r"\s+", " ", s).strip()


def norm_name(s: str) -> str:
    """会社名の突き合わせ用（全角半角・法人の種類・空白・記号をそろえる）"""
    s = unicodedata.normalize("NFKC", s or "").lower()
    s = re.sub(r"[\(（]株[\)）]|㈱|株式会社|有限会社|合同会社|\b(inc|corp|corporation|co|ltd|limited|llc|l\.?p|plc|n\.?v|s\.?a|ag|holdings?)\b\.?", "", s)
    s = re.sub(r"[\s・,.'’&\-ー‐/()（）「」※*＊]", "", s)
    s = re.sub(r"(注|※)\d+$", "", s)
    return s


FOOT = re.compile(r"\s*([\(（]注[\)）]?\s*[\d０-９,、]*[\)）]?|[※＊*]\s*[\d０-９,、]*|注\s*[\d０-９]+)\s*")
PCT = re.compile(r"(被所有)?\s*[\(（]?\s*(\d{1,3}(?:\.\d+)?)\s*[\)）]?")


def parse_affiliates(block: str) -> list[dict]:
    p = _Rows()
    p.feed(block)
    p._flush_text()
    kind, cols, out = None, None, []
    for typ, val in p.items:
        cells = val if typ == "row" else [val]
        joined = " ".join(cells)
        # 見出し（「(連結子会社)」など）
        if len(joined) <= 40 and not re.search(r"\d{2,}", joined):
            for pat, k in KINDS:
                if re.search(pat, joined):
                    kind = k
                    break
        if typ != "row":
            continue
        # 表の見出し行から列の位置を決める
        hc = [re.sub(r"\s", "", c) for c in cells]
        if any("名称" in c for c in hc) and any(re.search(r"議決権|所有", c) for c in hc):
            cols = {
                "name": next(i for i, c in enumerate(hc) if "名称" in c),
                "vote": next((i for i, c in enumerate(hc) if re.search(r"議決権|所有", c)), None),
                "biz": next((i for i, c in enumerate(hc) if re.search(r"事業の内容|主要な事業|事業内容", c)), None),
            }
            continue
        if not cols or kind is None or len(cells) <= cols["name"]:
            continue
        name = re.sub(r"(\s*[*＊※][\d０-９]*)+$|\s+[\d０-９,、]+$", "", FOOT.sub(" ", cells[cols["name"]]).strip()).strip(" *※＊")
        if not name or len(name) > 60 or re.search(r"^その他.*\d+\s*社|^他\s*\d+\s*社|名称|合計|計$|情報|^[\(（].*[\)）]$", name):
            continue
        vote_txt = cells[cols["vote"]] if cols["vote"] is not None and cols["vote"] < len(cells) else ""
        # 「(10.0) 100.0」のように括弧は間接所有分。括弧の外の数字を採る
        outside = re.sub(r"[\(（][^\)）]*[\)）]", " ", vote_txt or "")
        m = PCT.search(outside) if re.search(r"\d", outside) else PCT.search(vote_txt or "")
        vote = float(m.group(2)) if m else None
        held_by = bool(m and m.group(1)) or ("被所有" in vote_txt)
        biz = cells[cols["biz"]] if cols["biz"] is not None and cols["biz"] < len(cells) else ""
        out.append({"name": name, "kind": kind, "vote": vote, "held_by": held_by or kind in ("parent", "other_related"),
                    "business": FOOT.sub("", biz)[:40]})
    return out


TRUST = re.compile(r"信託|マスタートラスト|カストディ|日本トラスティ|資産管理サービス|証券金融|state street|jp ?morgan|"
                   r"bny|bank of new york|goldman|ssbtc|nomura|morgan stanley|barclays|citibank|hsbc|ubs|"
                   r"northern trust|bnp|societe generale|euroclear|custody|nominee|govern?ment of norway", re.I)
CORP = re.compile(r"株式会社|㈱|\(株\)|（株）|有限会社|合同会社|組合|財団|協会|機構|銀行|生命|損害保険|証券|"
                  r"\b(inc|corp|corporation|co|ltd|limited|llc|plc|fund|trust)\b", re.I)


def shareholder_kind(name: str) -> str:
    name = unicodedata.normalize("NFKC", name)
    if TRUST.search(name) or re.search(r"常任代理人|ステート ?ストリート|モルガン|ビーエヌワイ|バンク ?オブ ?ニューヨーク|ゴールドマン|ノーザン ?トラスト|シティバンク", name):
        return "trust"
    if re.search(r"(証券|證券)(株式会社|㈱|\(株\))?$|^(株式会社|㈱)?\S*(証券|證券)(株式会社|㈱)?$", name):
        return "trust"  # 証券会社の名義（顧客の口座分）
    if re.search(r"自己株|従業員持株会|持株会|役員持株", name):
        return "other"
    if CORP.search(name):
        return "company"
    if re.search(r"共済会|基金|財団|学園|大学", name):
        return "company"
    if re.fullmatch(r"[぀-ヿ一-鿿]{2,8}", re.sub(r"\s", "", name)):
        return "person"
    return "other"


def jp_relations(doc: str, probe: bool) -> dict:
    q = urllib.parse.urlencode({"type": 1, "Subscription-Key": F.edinet_key()})
    blob = F.http_get(f"{F.EDINET}/documents/{doc}?{q}", timeout=180)
    if not blob.startswith(b"PK"):
        raise RuntimeError(f"XBRL を取得できません: {blob[:120]!r}")
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        inst = [n for n in z.namelist() if "PublicDoc/" in n and n.endswith(".xbrl") and "/jpcrp" in n]
        if not inst:
            return {"affiliates": [], "shareholders": []}
        root = ET.fromstring(z.read(inst[0]))
    aff_block, holders = "", {}
    for el in root:
        name = el.tag.split("}")[-1]
        ctx = el.get("contextRef") or ""
        if name == "OverviewOfAffiliatedEntitiesTextBlock" and "Prior" not in ctx:
            aff_block = el.text or ""
        m = re.search(r"No(\d+)MajorShareholdersMember", ctx)
        if m and "Prior" not in ctx:
            r = holders.setdefault(int(m.group(1)), {"rank": int(m.group(1))})
            v = (el.text or "").strip()
            if name == "NameMajorShareholders":
                r["name"] = clean(v)
            elif name == "NumberOfSharesHeld":
                r["shares"] = float(v) if v else None
            elif name == "ShareholdingRatio":
                r["ratio"] = float(v) if v else None
    if probe:
        log(f"[調査] 関係会社の状況 {len(aff_block)}字: {clean(re.sub('<[^>]+>', ' ', aff_block))[:600]}")
    affiliates = parse_affiliates(aff_block) if aff_block else []
    shareholders = [h for _, h in sorted(holders.items()) if h.get("name")]
    for h in shareholders:
        h["kind"] = shareholder_kind(h["name"])
    return {"affiliates": affiliates, "shareholders": shareholders}


def us_relations(url: str, probe: bool) -> dict:
    folder = url.rsplit("/", 1)[0]
    idx = F.sec_json(folder + "/index.json")
    files = [f["name"] for f in idx["directory"]["item"]]
    ex = next((f for f in files if re.search(r"ex-?21", f, re.I) and re.search(r"\.(htm|html|txt)$", f, re.I)), None)
    if not ex:
        return {"affiliates": [], "shareholders": [], "note": "Exhibit 21 なし"}
    raw = F.http_get(f"{folder}/{ex}", F.sec_headers(), timeout=120).decode("utf-8", errors="replace")
    time.sleep(0.15)
    p = _Rows()
    p.feed(raw)
    p._flush_text()
    names = []
    rows = [v for t, v in p.items if t == "row"]
    if rows:
        for r in rows:
            cells = [c for c in r if c]
            if not cells or re.search(r"(?i)^(name|subsidiar|entity|jurisdiction|state or)", cells[0]):
                continue
            names.append({"name": cells[0][:80], "place": cells[-1][:40] if len(cells) > 1 else ""})
    else:  # 表でない一覧（1行に1社）
        for line in F.html_to_text(raw).splitlines():
            line = line.strip()
            if 3 <= len(line) <= 120 and not re.search(r"(?i)exhibit|subsidiaries of|^name|jurisdiction", line):
                names.append({"name": re.split(r"\s{2,}|\t|\s\(", line)[0][:80], "place": ""})
    affiliates = [{"name": n["name"], "kind": "subsidiary", "vote": None, "held_by": False, "business": n["place"]} for n in names[:400]]
    if probe:
        log(f"[調査] {ex}: {len(names)} 社 例 {[n['name'] for n in names[:8]]}")
    return {"affiliates": affiliates, "shareholders": [], "exhibit": f"{folder}/{ex}"}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 120))
    ap.add_argument("--probe", nargs="*")
    a = ap.parse_args(argv)
    deadline = time.time() + a.minutes * 60
    comp = F.read_json(U / "companies.json", None)
    st = F.read_json(U / "state.json", {})
    targets = [c for c in comp["companies"] if not a.probe or c["id"] in a.probe]
    targets.sort(key=lambda c: (c["sector"] != "2050", (REL / f"{c['id']}.json").exists(), c["market"] != "jp"))
    REL.mkdir(parents=True, exist_ok=True)
    n = ok = 0
    for c in targets:
        if time.time() > deadline:
            log("[つながり] 時間切れ。続きは次回")
            break
        p = REL / f"{c['id']}.json"
        old = F.read_json(p, {}) or {}
        if c["market"] == "jp":
            d = ((st.get("jp_docs") or {}).get(c["code"]) or {}).get("120")
            if not d:
                continue
            doc, filed, url = d["doc"], d["submitted"][:10], f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{d['doc']}"
        else:
            t = F.read_json(U / "text" / f"{c['id']}.json", {}) or {}
            if not t.get("url") or not t.get("desc", "").startswith("10-K"):
                continue
            doc, filed, url = t["doc"], t.get("filed"), t["url"]
        if not a.probe and old.get("doc") == doc and old.get("v") == REL_V:
            continue
        try:
            r = jp_relations(doc, bool(a.probe)) if c["market"] == "jp" else us_relations(url, bool(a.probe))
        except Exception as e:  # noqa: BLE001
            log(f"[つながり] {c['id']} {doc} 失敗: {e}")
            continue
        n += 1
        out = {"v": REL_V, "doc": doc, "filed": filed, "url": url, **r}
        if r["affiliates"] or r["shareholders"]:
            ok += 1
        if a.probe:
            log(f"[調査] {c['id']} → " + json.dumps(out, ensure_ascii=False)[:2500])
        F.write_json(p, out, compact=True)
        if not a.probe:
            H.refresh_rel(c["id"])  # 有報の後に大株主が変わっていれば重ねる
        if c["market"] == "jp":
            time.sleep(0.3)
        if n % 200 == 0:
            log(f"[つながり] {n} 社")
    log(f"[つながり] 今回 {n} 社を読み、{ok} 社で関係会社か大株主を取り出した")


if __name__ == "__main__":
    main()
