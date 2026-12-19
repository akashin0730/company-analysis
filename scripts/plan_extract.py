"""有報の「経営方針・経営環境及び対処すべき課題等」の本文から、中計の名前・期間・数値目標を機械で抜き出す。

通信なし・標準ライブラリだけ。plans.py（定期取得）から呼ぶ。手で書く深掘り（data/deep/）の簡易版で、
読み違いがあり得るので、画面では必ず「抜き出した元の文」も一緒に見せる。
"""
from __future__ import annotations

import re
import unicodedata

# 指標の名前 → (キー, 種類)。長い名前を先に（「営業利益率」を「営業利益」より先に）
KPIS = [
    (r"親会社(の)?(株主|所有者)に帰属する当期(純)?利益", "net_income", "money"),
    (r"売上高営業利益率|営業利益率", "op_margin", "pct"),
    (r"売上高経常利益率|経常利益率", "ord_margin", "pct"),
    (r"自己資本(当期純)?利益率|株主資本利益率|ＲＯＥ|ROE", "roe", "pct"),
    (r"投下資本利益率|ROIC", "roic", "pct"),
    (r"総資産(経常|当期純)?利益率|ROA", "roa", "pct"),
    (r"総還元性向", "total_payout", "pct"),
    (r"配当性向", "payout", "pct"),
    (r"自己資本比率", "equity_ratio", "pct"),
    (r"(ネット)?D/?Eレシオ", "de_ratio", "x"),
    (r"(１|1)株(当たり|あたり)当期純利益|EPS", "eps", "yen"),
    (r"連結受注高|受注高", "orders", "money"),
    (r"事業利益", "business_profit", "money"),
    (r"税引前(当期)?利益", "pretax_income", "money"),
    (r"経常利益", "ordinary_income", "money"),
    (r"営業利益", "operating_income", "money"),
    (r"当期純利益|純利益", "net_income", "money"),
    (r"売上収益|営業収益|売上高|連結売上", "revenue", "money"),
]
LABEL = {"revenue": "売上高", "operating_income": "営業利益", "ordinary_income": "経常利益", "net_income": "純利益",
         "op_margin": "営業利益率", "ord_margin": "経常利益率", "roe": "ROE", "roic": "ROIC", "roa": "ROA",
         "payout": "配当性向", "total_payout": "総還元性向", "equity_ratio": "自己資本比率", "de_ratio": "D/Eレシオ",
         "eps": "1株利益（EPS）", "orders": "受注高", "business_profit": "事業利益", "pretax_income": "税引前利益"}
# 画面に並べる順（規模 → 利益 → 効率 → 財務 → 還元）
SHOW = ["revenue", "orders", "operating_income", "business_profit", "ordinary_income", "pretax_income", "net_income", "eps",
        "op_margin", "ord_margin", "roe", "roic", "roa", "equity_ratio", "de_ratio", "payout", "total_payout"]
KPI_RX = re.compile("|".join(f"(?P<k{i}>{p})" for i, (p, _, _) in enumerate(KPIS)))
# 数字＋単位（「1兆1,600億円」「8,800億円」「10％」「0.7倍」「147.4円」）
NUM = r"(?:(?P<cho>\d+(?:\.\d+)?)兆(?P<oku2>\d[\d,]*)?億円|(?P<cho2>\d+(?:\.\d+)?)兆円|(?P<n>\d[\d,]*(?:\.\d+)?)(?P<u>億円|百万円|千円|万円|%|ポイント|倍|円))"
QUAL = r"(?P<q>以上|超え|超|程度|水準|以下|以内|台|規模|前後|を上回る水準|を上回る|を超える水準|を超える|を安定的に上回る)?"
VAL_RX = re.compile(NUM + QUAL)
PLAN_WORD = r"(?:中期経営計画|中期経営方針|中期経営戦略|中期事業計画|中期計画|中期ビジョン|中計|長期経営計画|長期ビジョン|長期経営ビジョン|経営計画)"
TARGET_WORD = re.compile(r"目標|目指|めざ|計画|ガイドライン|最終年度|KPI|ターゲット|水準を(維持|確保)|達成|引き上げ|まで|伸長|実現")
NOT_TARGET = re.compile(r"実績|前期|前年|当連結会計年度|当期の|業績予想|予想|見通し|見込")
YEAR_RX = re.compile(r"(20\d\d)年(?:(\d{1,2})月期|度)|FY\s?(20\d\d)|(20\d\d)年(?=に|まで|頃|の[^。]{0,6}目標)")


def norm(text: str) -> str:
    """全角英数を半角に、余計な空白を1つに。"""
    t = unicodedata.normalize("NFKC", text or "")
    t = t.replace("△", "-").replace("▲", "-")
    return re.sub(r"\s+", " ", t)


def _value(m: re.Match) -> tuple[float, str] | None:
    """数字を (値, 単位) に。金額は億円にそろえる。"""
    g = m.groupdict()
    if g.get("cho"):
        return float(g["cho"]) * 10000 + float((g.get("oku2") or "0").replace(",", "")), "億円"
    if g.get("cho2"):
        return float(g["cho2"]) * 10000, "億円"
    try:
        v = float(g["n"].replace(",", ""))
    except (TypeError, ValueError):
        return None
    u = g["u"]
    if u == "百万円":
        return v / 100, "億円"
    if u == "千円":
        return v / 100000, "億円"
    if u == "万円":
        return v / 10000, "億円"
    if u == "億円":
        return v, "億円"
    if u in ("%", "ポイント"):
        return v, "%"
    return v, u


def _kpi(m: re.Match):
    for i, (_, key, kind) in enumerate(KPIS):
        if m.group(f"k{i}"):
            return key, kind
    return None, None


def _fits(kind: str, unit: str) -> bool:
    return (kind == "money" and unit == "億円") or (kind == "pct" and unit == "%") or \
        (kind == "x" and unit == "倍") or (kind == "yen" and unit == "円")


def _year(s: str) -> str | None:
    """文中の最後に出てくる年（「2028年3月期」「2028年度」）。"""
    out = None
    for m in YEAR_RX.finditer(s):
        if m.group(1):
            out = f"{m.group(1)}年{m.group(2)}月期" if m.group(2) else f"{m.group(1)}年度"
        elif m.group(3):
            out = f"{m.group(3)}年度"
        else:
            out = f"{m.group(4)}年"
    return out


def plan_meta(t: str) -> dict:
    """中計の名前と期間。見つからなければ空。"""
    out: dict = {}
    # 名前: 中期経営計画「〇〇」／「〇〇」中期経営計画／第7次中期経営計画（長期ビジョンの名前は使わない）
    MID = r"(?:中期経営計画|中期経営方針|中期経営戦略|中期事業計画|中期計画|中計)"
    m = re.search(MID + r"\s?[(（]?[^「」。()（）]{0,3}[「『]([^」』]{2,30})[」』]", t) or \
        re.search(r"[「『]([^」』]{2,30})[」』]\s?(?:の|という)?\s?" + MID, t) or \
        re.search(r"(第\d+次" + MID + r")", t)
    if m:
        name = m.group(1)
        out["name"] = name if re.search(PLAN_WORD, name) else f"「{name}」"
    # 期間: （2024～2026年度）（2026～2028）2024年度から2026年度までの
    m = re.search(PLAN_WORD + r"[^。]{0,40}?[（(]?(20\d\d)\s*(?:年度?|年\d{1,2}月期)?\s*[～〜~\-ー－から]+\s*(20\d\d)", t) or \
        re.search(r"(20\d\d)年度?(?:\d{1,2}月期)?(?:から|～|〜|~)(20\d\d)年度?(?:\d{1,2}月期)?(?:まで)?の[^。]{0,15}" + PLAN_WORD, t)
    if m and 0 <= int(m.group(2)) - int(m.group(1)) <= 10:
        out["period"] = f"{m.group(1)}〜{m.group(2)}年度"
        out["final"] = int(m.group(2))
    else:
        m = re.search(r"(20\d\d)年(\d{1,2})月期を最終年度とする[^。]{0,30}" + PLAN_WORD, t) or \
            re.search(PLAN_WORD + r"[^。]{0,60}最終年度(?:である|となる)?[（(]?(20\d\d)年(\d{1,2})?", t)
        if m:
            out["period"] = f"最終年度 {m.group(1)}年" + (f"{m.group(2)}月期" if m.group(2) else "度")
            out["final"] = int(m.group(1))
    return out


def targets(t: str) -> list[dict]:
    """数値目標。「目標・計画・目指す」の近くにある「指標＋数字」の組を拾う。表の中の実績や予想は拾わない。"""
    found: dict[str, dict] = {}
    for km in KPI_RX.finditer(t):
        key, kind = _kpi(km)
        after = t[km.end():km.end() + 90]
        # 指標名の直後（「売上高8,800億円」「ROE10%以上」「売上高は1兆円を目指す」）
        vm = re.match(r"\s*(?:\([^)]{0,12}\))?\s*(?:目標|計画)?\s*(?:は|を|で|が|:|：|の)?\s*(?:目標|計画)?\s*(?:連結)?\s*", after)
        rest = after[vm.end():]
        v = VAL_RX.match(rest)
        if not v:
            continue
        val = _value(v)
        if not val or not _fits(kind, val[1]):
            continue
        # 表の行（数字が続けて並ぶ「1,258億円1,773億円1,300億円以上」）は、何の列か分からないので「以上」などが付いたものだけ
        row = [v]
        pos = v.end()
        while len(row) < 8:
            while pos < len(rest) and rest[pos] in " -/":
                pos += 1
            nx = VAL_RX.match(rest, pos)
            if not nx:
                break
            row.append(nx)
            pos = nx.end()
        if len(row) > 1:
            q = [r for r in row if r.group("q")]
            if not q:
                continue
            v = q[0]
            val = _value(v)
            if not val or not _fits(kind, val[1]):
                continue
        tail = rest[v.end():v.end() + 8]
        if tail[:2] in ("から", "より"):  # 「配当性向20%以上から…へ変更」の前の値
            continue
        # 「自己資本利益率は8.6%となり」「20.4%と前期末比で」は実績の説明
        if (tail[:1] == "と" and not re.match(r"と(する|し[てた、,]|すること|設定|定め|掲げ|置|いう|なる(よう|こと)|の目標|,|、)", tail)) or \
                re.match(r"でした|であり|に(改善|上昇|低下|増加|減少)|を(確保|計上)し(ました|た)", tail):
            continue
        # 「売上高1,000億円以上の鉄道業…」のような顧客・市場の説明
        if tail[:1] == "の" and not re.match(r"の(達成|実現|目標|水準|確保|維持|計画|利益|向上|ROE)", tail):
            continue
        pre = t[max(0, km.start() - 6):km.start()]
        if re.search(r"(当り|当たり|あたり|1人|1台|1件)$", pre):  # 「1人当り売上高」
            continue
        # 「ビックアイデアの売上高」のような一部の商品・事業の数字（「2025年度の売上高」「連結の売上高」は会社全体）
        if pre.endswith("の") and not re.search(r"(度|期|年|連結|全社|グループ|当社|計画|最終)の$", pre):
            continue
        before = t[max(0, km.start() - 160):km.start()]
        sent_start = before.rfind("。")
        near = before[sent_start + 1:] if sent_start >= 0 else before[-100:]
        after_s = t[km.end():km.end() + 80].split("。")[0]
        ctx = near + km.group(0) + after_s
        # 「当期は売上高…、営業利益率8.8%、ROE8.4%となりました」は実績の説明
        if re.search(r"となり|となって|でした|を記録|を計上|に(改善|上昇|低下)し", after_s) and not re.search(r"目指|目標と|を目標|計画と|予定", after_s):
            continue
        # 事業ごとの目標（「段ボール事業における中期経営計画については…売上高」）は会社全体の目標ではない
        if re.search(r"[^\d全各3-9二三四五]事業(における|では|は、|部門|セグメント)|セグメント(における|では|の)", near):
            continue
        if not TARGET_WORD.search(ctx) and not v.group("q"):
            continue
        if len(row) == 1 and NOT_TARGET.search(near[-40:]) and not re.search(r"目標|計画", near[-40:]):
            continue
        year = _year(near) if len(row) == 1 else None
        item = {"key": key, "label": LABEL[key], "value": round(val[0], 2), "unit": val[1],
                "qual": _q(v.group("q")), "when": year, "text": _clip(t, km.start(), km.end() + v.end() + 20)}
        found.setdefault((key, year or ""), item)  # 同じ指標・同じ年は最初に出てきたもの
    return list(found.values())


def _q(q: str | None) -> str:
    if not q:
        return ""
    return "以上" if q.startswith(("を上回る", "を超える", "を安定的")) else q


def _ykey(w: str | None) -> tuple:
    m = re.search(r"(20\d\d)", w or "")
    return (int(m.group(1)) if m else 0, w or "")


def _clip(t: str, s: int, e: int) -> str:
    """抜き出した元の文（前後を少し）。"""
    a = max(t.rfind("。", 0, s) + 1, s - 80)
    b = t.find("。", e)
    b = min(b + 1 if b >= 0 else len(t), e + 60)
    return t[a:b].strip()


def indicator_passage(t: str, limit: int = 600) -> str:
    """「目標とする経営指標」「客観的な指標」の段落の冒頭（画面で原文として見せる）。"""
    m = re.search(r"(目標とする経営指標|経営上の目標の達成状況を判断するための客観的な指標|客観的な指標|経営指標等?)", t)
    if not m:
        return ""
    s = t[m.end():m.end() + limit + 200]
    s = re.sub(r"^[\s)）】、。等]+", "", s)
    # 次の見出し「(3)」「３」の手前で止める
    cut = re.search(r"\s[(（]\d{1,2}[)）]\s?\S", s[40:])
    if cut:
        s = s[:40 + cut.start()]
    return s[:limit].strip() + ("…" if len(s) > limit else "")


def plan_sentences(t: str, limit: int = 3) -> list[str]:
    """中計に触れた文のうち、数字や方針が書いてあるものを少し（重点施策の手がかり）。"""
    out = []
    for sent in re.split(r"(?<=。)", t):
        sent = sent.strip()
        if 30 <= len(sent) <= 260 and re.search(PLAN_WORD, sent) and re.search(r"重点|戦略|施策|柱|目指|推進|取り組", sent) \
                and not re.search(r"将来に関する事項|保証するものではありません", sent):
            out.append(sent)
            if len(out) >= limit:
                break
    return out


TABLE_RX = re.compile(r"(?:[^¶]*\|[^¶]*¶)+")
COL_TARGET = re.compile(r"目標|計画|ガイドライン|目指|最終年度|KPI|ターゲット|経営指標")
COL_NOT = re.compile(r"実績|予想|見通し|見込|前期|前年|増減|比較|差異|対比|伸び率|策定時|当初")


def _cells(row: str) -> list[str]:
    cs = [c.strip() for c in row.split("|")]
    return cs[:-1] if cs and cs[-1] == "" else cs


def table_targets(t: str) -> tuple[list[dict], str]:
    """表（セル区切り「|」、行末「¶」）から目標の列を探して、指標ごとの目標を取る。表を除いた本文も返す。"""
    found: list[dict] = []
    for tm in TABLE_RX.finditer(t):
        rows = [_cells(r) for r in tm.group(0).split("¶") if "|" in r]
        # 1行目の最初のセルには、表の前の文章がくっついている（行の始まりの印が無いため）。最後の文だけ残す
        if rows and rows[0]:
            rows[0][0] = re.split(r"[。:：]", rows[0][0])[-1][-40:].strip()
        # 文章を表で組んだだけのもの（長い段落のセル）はデータの表ではない。文の抜き出しに任せる
        if len(rows) < 2 or any(len(c) > 120 for r in rows for c in r):
            continue
        before = t[max(0, tm.start() - 200):tm.start()]
        width = max(len(r) for r in rows)
        # 見出しの行（数字の値が無い行）を、列ごとに右寄せでまとめる（結合セルで列数が少ない行があるため）
        heads = [""] * width
        body = []
        for r in rows:
            numeric = any(VAL_RX.search(c) or re.fullmatch(r"-?\d[\d,]*(\.\d+)?", c) for c in r[1:])
            if not body and not numeric and not KPI_RX.match(r[0] or ""):
                off = width - len(r)
                for j, c in enumerate(r):
                    if len(c) <= 40:
                        heads[j + off] = (heads[j + off] + " " + c).strip()
                continue
            body.append(r)
        unit_hint = "億円" if "億円" in before[-60:] + " ".join(heads) else "百万円" if "百万円" in before[-60:] + " ".join(heads) else None
        for r in body:
            km = KPI_RX.search(r[0] or "")
            if not km or len(r[0]) > len(km.group(0)) + 12:
                continue
            key, kind = _kpi(km)
            off = width - len(r)
            pick = None
            for j in range(len(r) - 1, 0, -1):
                h = heads[j + off]
                v = VAL_RX.search(r[j]) or (unit_hint and kind == "money" and re.fullmatch(r"-?\d[\d,]*(\.\d+)?", r[j]) and
                                           VAL_RX.search(r[j] + unit_hint))
                if not v:
                    continue
                good = (COL_TARGET.search(h) and not COL_NOT.search(h)) or bool(v.group("q"))
                if good:
                    pick = (v, h)
                    break
            if not pick and COL_TARGET.search(before[-120:]) and not COL_NOT.search(" ".join(heads)):
                # 表全体が目標の表（「中計の目標」の直後で、実績の列が無い）
                for j in range(len(r) - 1, 0, -1):
                    v = VAL_RX.search(r[j])
                    if v:
                        pick = (v, heads[j + off])
                        break
            if not pick:
                continue
            v, h = pick
            val = _value(v)
            if not val or not _fits(kind, val[1]):
                continue
            found.append({"key": key, "label": LABEL[key], "value": round(val[0], 2), "unit": val[1], "qual": _q(v.group("q")),
                          "when": _year(h) or _year(before[-80:]), "text": (h + "｜" + " ".join(r)).strip()[:160], "from": "table"})
    rest = TABLE_RX.sub(" ", t)
    return found, rest


def extract(raw: str) -> dict:
    t = norm(raw)
    meta = plan_meta(t.replace("|", " ").replace("¶", " "))
    has_plan = bool(meta) or bool(re.search(PLAN_WORD, t))
    tt, _ = table_targets(t)
    flat = re.sub(r"\s*[|¶]\s*", " ", t)
    # 表から取れたものを先に。文から取れたものは、同じ指標で年か値が重なるものを除いて足す
    tg = tt + [x for x in targets(flat) if not any(y["key"] == x["key"] and (y.get("when") == x.get("when") or y["value"] == x["value"]) for y in tt)]
    # 同じ指標が複数あれば、年の違うものを2つまで（中計の最終年度と、その先の長期目標など）。年の無いものは年のあるものに負ける
    best: dict[str, list] = {}
    for x in tg:
        lst = best.setdefault(x["key"], [])
        if any((o.get("when") or "") == (x.get("when") or "") for o in lst):
            continue
        lst.append(x)
    tg = []
    for k, lst in best.items():
        dated = [x for x in lst if x.get("when")]
        lst = sorted(dated, key=lambda x: _ykey(x["when"]))[-2:] if dated else lst[:1]
        tg += lst
    tg.sort(key=lambda x: (SHOW.index(x["key"]), _ykey(x.get("when"))))
    return {"has_plan": has_plan, **meta, "targets": tg, "indicator": indicator_passage(flat),
            "sentences": plan_sentences(flat)}
