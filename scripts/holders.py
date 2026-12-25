"""大株主の顔ぶれ（data/u/rel/<id>.json の「大株主の状況」）から、
安定株主の割合・ファンドの持ち株・買収されやすさの目安を出す。universe.py の step_views が一覧用の要約に足す。

- 安定株主: 事業会社・個人（創業家など）・持株会や財団など、ふだん売買しない株主。ファンドは除く
- ファンド: 投資事業組合・ファンド・投資会社。そのうち「物言う株主」として知られるところは activist
- 信託銀行や海外の保管銀行の名義（kind=trust）は、投資家が多数まとまった名義なので安定株主にもファンドにも入れない
  （名義の後ろにファンド名が書かれていればファンドとして数える）
買収されやすさは機械的な目安（0〜100、高いほど買収・ファンドの提案を受けやすい）。持ち合い・買収防衛策・経営陣の方針は見ていない。
"""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 物言う株主（アクティビスト）として報道で知られるファンド・投資家。名前の一部で見る（NFKC・大文字）
ACTIVISTS = [
    ("エフィッシモ", r"EFFISSIMO|エフィッシモ"),
    ("ストラテジックキャピタル", r"STRATEGIC CAPITAL|ストラテジックキャピタル"),
    ("村上系（シティインデックスイレブンス・レノ・南青山不動産・野村絢 ほか）",
     r"シティインデックスイレブンス|CITY ?INDEX ?ELEVENTH|^(株式会社)?レノ$|南青山不動産|エスグラント|野村 ?絢|AYA NOMURA|C&I ?(ホールディングス|HOLDINGS)|オフィスサポート"),
    ("オアシス", r"OASIS|オアシス"),
    ("エリオット", r"ELLIOTT|エリオット"),
    ("バリューアクト", r"VALUEACT|バリューアクト"),
    ("ダルトン／ニッポン・アクティブ・バリュー", r"DALTON|ダルトン|NAVF|NIPPON ACTIVE VALUE|ニッポン・?アクティブ・?バリュー"),
    ("3Dインベストメント", r"3D OPPORTUNITY|3D INVESTMENT|3Dインベストメント|スリーディー・?インベストメント"),
    ("ひびき・パース", r"HIBIKI|ひびき"),
    ("アセット・バリュー・インベスターズ", r"ASSET VALUE INVESTORS|AVI JAPAN|アセット・?バリュー・?インベスターズ"),
    ("ファラロン", r"FARALLON|ファラロン"),
    ("パリサー", r"PALLISER|パリサー"),
    ("キング・ストリート", r"KING STREET|キング・?ストリート"),
    ("サード・ポイント", r"THIRD POINT|サード・?ポイント"),
    ("ミリ・キャピタル", r"MIRI CAPITAL|ミリ・?キャピタル"),
    ("スパークス（SFPバリュー・リアライゼーション）", r"SFP VALUE REALIZATION"),
    ("LIM（イベント・ドリブン）", r"LIM JAPAN EVENT"),
    ("みさき投資", r"MISAKI ENGAGEMENT|みさき投資"),
    ("ジャパン・アクティベーション・キャピタル", r"JAPAN ACTIVATION CAPITAL"),
    ("タイヨウ", r"TAIYO (FUND|JUPITER|HANEI|PACIFIC)|タイヨウ・?ファンド"),
    ("インダス", r"INDUS (CAPITAL|JAPAN)"),
    ("ブランデス", r"BRANDES"),
]
ACT_RE = [(lbl, re.compile(p)) for lbl, p in ACTIVISTS]

# ファンド・投資会社（PE・VC・ヘッジファンドなど）
FUND_RE = re.compile(r"投資(事業)?\s*(有?限)?\s*(責任)?\s*組合|ファンド|FUND\b|FUNDS\b|MASTER\b|\bL\.?P\.?\b|LIMITED PARTNERSHIP|"
                     r"CAPITAL MANAGEMENT|キャピタル|PARTNERS|パートナーズ|インベストメント|INVESTMENTS?\b|INVESTORS")
# 年金・指数連動・顧客口座のまとめ名義など、ファンドの名前が付いていても「物を言わない」投資家
PASSIVE_RE = re.compile(r"PENSION|年金|ETF|ISHARES|VANGUARD|INDEX|UCITS|CLIENTS?\b|NON ?TREATY|OMNIBUS|TAX EXEMPT|"
                        r"RETIREMENT|DEPOSITARY|SEGREGATED|CUSTOMER|FIDELITY|NORGES|GOVERNMENT|SOVEREIGN|投資信託|証券投資信託|"
                        r"LUXEMBOURG FUNDS|FUND SERVICES|STATE STREET|SSBTC|SSB |JPMSE|BNYM|CITIBANK|EQ CO|"
                        r"日本マスタートラスト|カストディ|信託銀行|キャピタル株式会社$|証券")
# 銀行系・事業会社系のVC（三菱UFJキャピタルなど）は「物を言う」ことはまず無いので、ファンドに数えるが目立たせない


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", s or "").upper()
    return re.sub(r"\(常任代理人[^)]*\)?|常任代理人.*$", "", s).strip()


def classify(name: str, kind: str) -> str:
    """activist / fund / stable / inst（信託・保管銀行の名義など）"""
    n = _norm(name)
    if any(r.search(n) for _, r in ACT_RE):
        return "activist"
    if FUND_RE.search(n) and not PASSIVE_RE.search(n):
        return "fund"
    if kind == "trust":
        return "inst"
    return "stable"


def activist_label(name: str) -> str | None:
    n = _norm(name)
    return next((lbl for lbl, r in ACT_RE if r.search(n)), None)


def apply_updates(rel: dict, moves: list[dict], period_end: str) -> dict:
    """有報の大株主の一覧に、有報の基準日より後に分かった持ち分の変化を重ねる。
    moves は data/deep/<id>.json の ma.holders のうち in_doc（有報に載っている株主名の一部）と after がある行。
    有報のままの一覧は shareholders_doc に残し、何度かけても同じ結果になる。新しい有報が出れば古い変化は自然に外れる"""
    out = {k: v for k, v in rel.items() if k not in ("shareholders_doc", "updates")}
    doc = rel.get("shareholders_doc") or rel.get("shareholders") or []
    out["shareholders"] = doc
    latest = {}
    for m in sorted(moves, key=lambda m: m["date"]):
        r = re.fullmatch(r"([\d.]+)%", m.get("after") or "")
        if m.get("in_doc") and r and len(m["date"]) == 7 and m["date"] > period_end[:7]:
            latest[_norm(m["in_doc"])] = (float(r.group(1)) / 100, m)
    cur, ups = [], []
    for h in doc:
        hit = next((v for k, v in latest.items() if k in _norm(h["name"])), None)
        if not hit:
            cur.append(h)
            continue
        ratio, m = hit
        ups.append({"name": h["name"], "before": h.get("ratio"), "after": ratio, "date": m["date"], "url": m["url"], "src": m["src"]})
        if ratio > 0:
            cur.append({**{k: v for k, v in h.items() if k != "shares"}, "ratio": ratio})
    if ups:
        cur.sort(key=lambda h: -(h.get("ratio") or 0))
        out.update(shareholders=[{**h, "rank": i} for i, h in enumerate(cur, 1)], shareholders_doc=doc, updates=ups, period_end=period_end)
    return out


def refresh_rel(cid: str) -> dict | None:
    """data/u/rel/<id>.json に、深掘りで見つけた大株主の変化を重ねて書き直し、その中身を返す。"""
    rd = lambda d: json.loads(p.read_text(encoding="utf-8")) if (p := ROOT / "data" / d / f"{cid}.json").exists() else None
    rel = rd("u/rel")
    if not rel or not rel.get("shareholders"):
        return rel
    moves = ((rd("deep") or {}).get("ma") or {}).get("holders") or []
    if not rel.get("updates") and not any(m.get("in_doc") for m in moves):
        return rel
    desc = next((s.get("desc") or "" for s in (rd("u/co") or {}).get("src", []) if s.get("url") == rel.get("url")), "")
    end = re.search(r"－(\d{4})/(\d\d)/(\d\d)\)", desc)  # 「第6期(2025/06/01－2026/05/31)」の期末＝大株主の基準日
    new = apply_updates(rel, moves, "-".join(end.groups()) if end else rel.get("filed") or "9999")
    if new != rel:
        (ROOT / "data/u/rel" / f"{cid}.json").write_text(json.dumps(new, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    return new


def profile_us(h: dict | None) -> dict:
    """米国: 13F（機関投資家の保有届出。scripts/us_holders.py）から、一覧用の要約。
    創業者・役員・事業会社の持ち株が載らないので、安定株主の割合と買収されやすさの点数は出さない"""
    if not h or not h.get("shareholders"):
        return {}
    acts = h.get("acts") or []
    out = {"top10": sum(x["ratio"] for x in h["shareholders"]), "inst": h.get("total"), "act": sum(x["ratio"] for x in acts) or None,
           "funds": [[_norm(x["name"])[:40], round(x["ratio"], 4), 1] for x in acts] or None, "activist": 1 if acts else None}
    return {k: v for k, v in out.items() if v is not None}


def profile(rel: dict | None, s: dict) -> dict:
    """一覧用の要約 s（market_cap, pbr, payout, net_income …）と大株主から、株主構成の要約と買収されやすさの目安。"""
    if not rel or not rel.get("shareholders"):
        return {}
    H = [h for h in rel["shareholders"] if h.get("ratio") is not None]
    if not H:
        return {}
    cls = [(h, classify(h["name"], h.get("kind", ""))) for h in H]
    sm = lambda k: sum(h["ratio"] for h, c in cls if c == k)
    stable, fund, act, inst = sm("stable"), sm("fund") + sm("activist"), sm("activist"), sm("inst")
    top10 = sum(h["ratio"] for h in H)
    parent = next((a for a in rel.get("affiliates", []) if a.get("kind") == "parent"), None)
    other = next((a for a in rel.get("affiliates", []) if a.get("kind") == "other_related"), None)
    top = H[0]
    big = top["ratio"] >= 1 / 3 and classify(top["name"], top.get("kind", "")) == "stable"

    # 買収されやすさ（0〜100）
    sc = 50 - stable * 80
    if big or (other and (other.get("vote") or 0) >= 33.4):
        sc -= 30
    sc += min(25, fund * 150) + (15 if act > 0 else 0)
    pbr, payout, cap = s.get("pbr"), s.get("payout"), s.get("market_cap")
    if pbr is not None:
        sc += 10 if pbr < 1 else 0
        sc += 5 if pbr < 0.7 else 0
    # 配当性向が低い（利益を株主に回していない）と、増配・自社株買いを求める提案の余地が大きい
    low_payout = payout is not None and (s.get("net_income") or 0) > 0 and payout < 0.1
    if low_payout:
        sc += 10
    cap_y = cap * (1 if s.get("currency") == "JPY" else 150) if cap else None
    if cap_y and cap_y >= 1e12:
        sc -= 15
    if top10 < 0.3:
        sc += 5  # 上位10名を合わせても3割に届かない＝株主が細かく散らばっている
    if parent:
        sc = min(sc, 10)
    sc = max(0, min(100, round(sc)))

    funds = [[_norm(h["name"])[:40], round(h["ratio"], 4), 1 if c == "activist" else 0] for h, c in cls if c in ("fund", "activist")]
    out = {"stable": stable, "fund": fund or None, "act": act or None, "inst": inst, "top10": top10, "takeover": sc,
           "funds": funds[:4] or None, "activist": 1 if act > 0 else None,
           "dispersed": 1 if top10 < 0.3 or stable < 0.1 else None, "low_payout": 1 if low_payout else None,
           "parent": parent["name"][:40] if parent else None}
    return {k: v for k, v in out.items() if v is not None}
