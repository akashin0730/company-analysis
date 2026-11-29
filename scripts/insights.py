#!/usr/bin/env python3
"""決算データと開示本文から、画面用の「特徴カード」を Claude で作って data/insight/ に保存する。

    ANTHROPIC_API_KEY=... python scripts/insights.py            # 材料が変わった会社・業界だけ作り直す
    python scripts/insights.py --only JP_1812 --force             # 1社だけ作り直す

材料（決算書類・数値）が前回と同じなら API を呼ばないので、毎日動かしても費用はかからない。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

import anthropic

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "insight"
MODEL = "claude-opus-5-5"
PROMPT_VERSION = 1  # プロンプトや形式を変えたら上げる → 全部作り直す
SECTION_CHARS = 20000  # 1節あたり Claude に渡す最大文字数

SECTION_NAMES = {
    "jp": {"business": "事業の内容", "policy": "経営方針、経営環境及び対処すべき課題等", "risks": "事業等のリスク",
           "mdna": "経営者による財政状態、経営成績及びキャッシュ・フローの状況の分析",
           "sustainability": "サステナビリティに関する考え方及び取組", "rnd": "研究開発活動"},
    "us": {"business": "Item 1. Business", "risks": "Item 1A. Risk Factors",
           "mdna": "Item 7. Management's Discussion and Analysis"},
}
SOURCES = ["business", "policy", "risks", "mdna", "sustainability", "rnd", "numbers"]


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def read_json(p: Path, default=None):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(p: Path, obj):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def digest(*parts) -> str:
    return hashlib.sha256(json.dumps([PROMPT_VERSION, MODEL, *parts], ensure_ascii=False, sort_keys=True)
                          .encode()).hexdigest()[:16]


# ---------------------------------------------------------------- 出力の形

def _obj(props: dict, required=None) -> dict:
    return {"type": "object", "properties": props, "required": required or list(props), "additionalProperties": False}


S = {"type": "string"}
SRC = {"type": "string", "enum": SOURCES}
POINT = _obj({"title": S, "detail": S, "source": SRC})
COMPANY_SCHEMA = _obj({
    "one_liner": S,
    "tags": {"type": "array", "items": S},
    "business": _obj({"summary": S, "pillars": {"type": "array", "items": _obj({"name": S, "detail": S})}}),
    "dx": _obj({"has_info": {"type": "boolean"}, "summary": S, "points": {"type": "array", "items": POINT}}),
    "strategy": _obj({"summary": S, "points": {"type": "array", "items": POINT}}),
    "risks": {"type": "array", "items": POINT},
    "numbers": S,
    "faq": {"type": "array", "items": _obj({"q": S, "a": S, "source": SRC})},
})
SECTOR_SCHEMA = _obj({
    "headline": S,
    "lead": S,
    "points": {"type": "array", "items": _obj({"title": S, "detail": S})},
    "dx": S,
    "faq": {"type": "array", "items": _obj({"q": S, "a": S})},
})

COMPANY_PROMPT = """あなたは建設・住宅業界に詳しい企業アナリストです。下の決算数値と開示本文「だけ」を根拠に、個人が会社の特徴を数分でつかめる日本語のカードを作ってください。

守ること:
- 本文と数値に書かれていないことは書かない。推測や一般論で補わない。DX・デジタルへの言及が本文に無ければ dx.has_info を false にし、summary に「開示本文に具体的な記載なし」と書く。
- 数字を使うときは本文か数値表の値をそのまま使い、単位（億円、百万ドル、%）を付ける。英語の開示でも日本語で書く。
- 硬い報告書調ではなく、平易で短い文にする。箇条の detail は1〜2文。
- source には根拠にした節のキー（{source_keys}）か、数値表なら numbers を入れる。

各項目:
- one_liner: 何で稼ぐ会社か＋いまの特徴を、60字以内の1文で。
- tags: 会社の特徴を表す短い言葉を3〜5個（例「海外比率が高い」「ROE10%超が目標」）。
- business: 事業の柱を2〜5個。
- dx: DX・デジタル・技術投資の方針と具体策を2〜4点（金額や目標があれば必ず入れる）。
- strategy: 中期計画・経営方針・課題への対応を2〜4点。
- risks: 主なリスクを重要な順に3〜5点。
- numbers: 数値表から読み取れる業績の流れを2〜3文で（売上の伸び、利益率の変化、直近の期中の動き）。
- faq: この会社について人が聞きそうな質問と答えを4〜6組。答えは2〜4文、数字と根拠つき。

<company name="{name}" market="{market}" sector="{sector}" currency_unit="{unit}">
<numbers>
{numbers}
</numbers>
{sections}
</company>"""

SECTOR_PROMPT = """あなたは建設・住宅業界に詳しい企業アナリストです。下は「{sector}」業種の日米の会社の決算指標と、各社の特徴カードの要約です。これ「だけ」を根拠に、業界ページの冒頭に置く日本語の解説を作ってください。

守ること:
- 下に無い情報（市場規模、政策、他社など）は書かない。会社名と数字を挙げて具体的に。
- 日本と米国の違いが分かるように書く。比率で比べ、通貨の違う金額は直接比べない。
- 平易で短い文にする。

各項目:
- headline: 業界の今を表す40字以内の見出し。
- lead: 2〜3文の要約。
- points: 押さえるべき点を3〜5個（title と1〜2文の detail）。
- dx: 各社のDX・デジタルへの取り組みの違いを2〜4文で。記載がない会社は触れない。
- faq: この業界について人が聞きそうな質問と答えを4〜6組（答えは2〜4文）。

<sector name="{sector}">
<metrics>
{metrics}
</metrics>
<cards>
{cards}
</cards>
</sector>"""


# ---------------------------------------------------------------- 材料づくり

def _fmt(v, kind, cur):
    if v is None:
        return "—"
    if kind == "m":
        return f"{v / (1e8 if cur == 'JPY' else 1e6):,.0f}"
    if kind == "p":
        return f"{v * 100:.1f}%"
    return f"{v:,.2f}"


ROWS = [("売上高", "revenue", "m"), ("営業利益", "operating_income", "m"), ("経常利益", "ordinary_income", "m"),
        ("税引前利益", "pretax_income", "m"), ("純利益", "net_income", "m"), ("営業利益率", "op_margin", "p"),
        ("税引前利益率", "pretax_margin", "p"), ("ROE", "roe", "p"), ("自己資本比率", "equity_ratio", "p"),
        ("営業CF", "ocf", "m"), ("投資CF", "icf", "m"), ("設備投資", "capex", "m"), ("従業員数", "employees", "n")]


def numbers_table(view: dict) -> str:
    cur = view["currency"]
    lines = []
    for title, rows in (("通期", view["annual"][-5:]), ("期中（日本は期首からの累計、米国は3か月）", view["interim"][-5:])):
        if not rows:
            continue
        hdr = [r["end"] + (f"({r['months']}か月)" if "months" in r else "") for r in rows]
        lines.append(f"[{title}] 期末\t" + "\t".join(hdr))
        for label, k, kind in ROWS:
            if any(r.get(k) is not None for r in rows):
                lines.append(label + "\t" + "\t".join(_fmt(r.get(k), kind, cur) for r in rows))
    return "\n".join(lines)


def ask(prompt: str, schema: dict) -> dict:
    client = anthropic.Anthropic()
    for attempt in range(3):
        try:
            msg = client.beta.messages.create(
                model=MODEL,
                max_tokens=16000,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": "medium", "format": {"type": "json_schema", "schema": schema}},
                messages=[{"role": "user", "content": prompt}],
            )
        except anthropic.RateLimitError:
            log("  利用上限に達したので60秒待ちます")
            time.sleep(60)
            continue
        except anthropic.APIConnectionError:
            time.sleep(10)
            continue
        if msg.stop_reason == "refusal":
            raise RuntimeError("Claude が回答を控えました")
        if msg.stop_reason == "max_tokens":
            raise RuntimeError("出力が長すぎて途中で切れました")
        text = next(b.text for b in msg.content if b.type == "text")
        return json.loads(text)
    raise RuntimeError("API を3回試しましたが失敗しました")


def company_card(c: dict, sectors: dict, force: bool) -> dict | None:
    view = read_json(DATA / "view" / f"{c['id']}.json")
    if not view:
        return None
    text = read_json(DATA / "text" / f"{c['id']}.json", {}) or {}
    secs = {k: v[:SECTION_CHARS] for k, v in (text.get("sections") or {}).items() if v}
    last_a = view["annual"][-1]["end"] if view["annual"] else None
    last_i = view["interim"][-1]["end"] if view["interim"] else None
    h = digest(c["id"], text.get("doc"), text.get("limit"), last_a, last_i)
    p = OUT / f"{c['id']}.json"
    old = read_json(p, {})
    if not force and old.get("hash") == h:
        return old
    names = SECTION_NAMES[c["market"]]
    sections = "\n".join(f'<section key="{k}" title="{names.get(k, k)}">\n{v}\n</section>' for k, v in secs.items())
    prompt = COMPANY_PROMPT.format(
        source_keys=", ".join(list(secs) or ["numbers"]), name=c["name"], market="日本" if c["market"] == "jp" else "米国",
        sector=sectors[c["sector"]], unit="億円" if view["currency"] == "JPY" else "百万ドル",
        numbers=numbers_table(view), sections=sections or "<section>開示本文は未取得</section>")
    log(f"[insight] {c['name']} を作成中…")
    card = ask(prompt, COMPANY_SCHEMA)
    out = {"hash": h, "model": MODEL, "made": time.strftime("%Y-%m-%d"), "doc": text.get("doc"),
           "doc_desc": text.get("desc"), "doc_url": text.get("source"), "section_titles": names, **card}
    write_json(p, out)
    return out


def sector_card(sec: str, title: str, companies: list[dict], cards: dict, force: bool):
    idx = read_json(DATA / "index.json", {})
    rows = [r for r in idx.get("companies", []) if r["sector"] == sec]
    if not rows:
        return
    h = digest(sec, [(r["id"], r.get("fy_end"), r.get("latest_interim_end")) for r in rows],
               sorted(cards[r["id"]]["hash"] for r in rows if r["id"] in cards))
    p = OUT / f"sector_{sec}.json"
    if not force and read_json(p, {}).get("hash") == h:
        return
    pc = lambda v: "—" if v is None else f"{v * 100:.1f}%"
    metrics = "会社\t市場\t決算期\t売上前年比\t売上3年平均\t営業利益率\t税引前利益率\tROE\t自己資本比率\n" + "\n".join(
        f"{r['name']}\t{'日本' if r['market'] == 'jp' else '米国'}\t{r.get('fy_end')}\t{pc(r.get('rev_growth'))}\t"
        f"{pc(r.get('rev_cagr3'))}\t{pc(r.get('op_margin'))}\t{pc(r.get('pretax_margin'))}\t{pc(r.get('roe'))}\t"
        f"{pc(r.get('equity_ratio'))}" for r in rows)
    cs = "\n".join(f"- {r['name']}: {cards[r['id']]['one_liner']} / DX: {cards[r['id']]['dx']['summary']}"
                   for r in rows if r["id"] in cards)
    log(f"[insight] 業界 {title} を作成中…")
    card = ask(SECTOR_PROMPT.format(sector=title, metrics=metrics, cards=cs), SECTOR_SCHEMA)
    write_json(p, {"hash": h, "model": MODEL, "made": time.strftime("%Y-%m-%d"), "sector": sec, **card})


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="会社ID（例 JP_1812）。指定すると業界カードは作らない")
    ap.add_argument("--force", action="store_true", help="材料が同じでも作り直す")
    a = ap.parse_args(argv)
    watch = read_json(DATA / "watchlist.json")
    sectors = watch["sectors"]
    cards, failed = {}, 0
    for c in watch["companies"]:
        if a.only and c["id"] != a.only:
            continue
        try:
            card = company_card(c, sectors, a.force)
            if card:
                cards[c["id"]] = card
        except Exception as e:  # 1社の失敗で全体を止めない
            failed += 1
            log(f"[insight] {c['name']} 失敗: {e}")
    if not a.only:
        # 業界・全体への質問で使う、各社カードの要約
        write_json(OUT / "digest.json", {i: {"one_liner": c.get("one_liner"), "tags": c.get("tags"),
                                             "dx": (c.get("dx") or {}).get("summary")} for i, c in cards.items()})
        for sec, title in sectors.items():
            try:
                sector_card(sec, title, watch["companies"], cards, a.force)
            except Exception as e:
                failed += 1
                log(f"[insight] 業界 {title} 失敗: {e}")
    log(f"[insight] 完了（失敗 {failed} 件）")


if __name__ == "__main__":
    main()
