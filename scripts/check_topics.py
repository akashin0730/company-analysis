#!/usr/bin/env python3
"""テーマ横断カード（data/topic/*.json）の点検。

- 引用（issues[].quote）が、その会社の data/text/<id>.json の本文にそのまま入っているか
- 必須の項目がそろっているか、index.json に載っているか、タグが issue_tags にあるか
- 売上・利益を書いた会社は、両方そろっているか

使い方: python3 scripts/check_topics.py   （問題があれば一覧を出して終了コード 1）
  --changed <「状態<TAB>ファイル名」の一覧> を付けると、一覧に無いカードの引用の食い違いは「注意」に留める。
  有報が新しい期に入れ替わって古いカードの引用が合わなくなっても、関係の無い PR の自動マージを止めないため。
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOPIC = ROOT / "data" / "topic"
TEXT = ROOT / "data" / "text"


def norm(s):
    # 空白の違いだけは許す（原文の改行・全角空白は保存時にまちまち）
    return re.sub(r"\s+", "", str(s or "")).replace("　", "")


def main():
    errs, notes = [], []
    changed = {x.split("\t", 1)[-1] for x in Path(sys.argv[2]).read_text(encoding="utf-8").splitlines()} if sys.argv[1:2] == ["--changed"] else None
    index = json.loads((TOPIC / "index.json").read_text(encoding="utf-8"))
    listed = {c["id"]: c for c in index.get("cards", [])}
    texts = {}
    for f in sorted(TOPIC.glob("*.json")):
        if f.name == "index.json":
            continue
        cid = f.stem
        try:
            card = json.loads(f.read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001
            errs.append(f"{f.name}: JSON として読めない ({e})")
            continue
        where = f.name
        if card.get("id") != cid:
            errs.append(f"{where}: id が {card.get('id')} でファイル名と違う")
        for k in ("title", "made", "lead", "companies", "issue_tags", "next"):
            if not card.get(k):
                errs.append(f"{where}: {k} が無い")
        meta = listed.get(cid)
        if not meta:
            errs.append(f"{where}: index.json に載っていない")
        else:
            m = meta.get("match", {})
            if not (m.get("region") or m.get("words")):
                errs.append(f"{where}: index の match に region か words が要る")
            if set(meta.get("companies", [])) != {c["id"] for c in card.get("companies", [])}:
                errs.append(f"{where}: index の companies がカードの会社と違う")
        if card.get("kind") == "abroad" and not card.get("region_label"):
            errs.append(f"{where}: abroad カードには region_label が要る")
        tags = card.get("issue_tags", {})
        for c in card.get("companies", []):
            who = f"{where} / {c.get('name')}"
            if (c.get("sales") is None) != (c.get("profit") is None):
                errs.append(f"{who}: sales と profit は両方書くか、両方書かない")
            if not c.get("src", {}).get("url"):
                errs.append(f"{who}: src.url が無い")
            if c["id"] not in texts:
                p = TEXT / f"{c['id']}.json"
                texts[c["id"]] = norm("".join(map(str, json.loads(p.read_text(encoding="utf-8")).get("sections", {}).values()))) if p.exists() else None
            body = texts[c["id"]]
            for i in c.get("issues", []):
                if i.get("tag") not in tags:
                    errs.append(f"{who}: タグ {i.get('tag')} が issue_tags に無い")
                q = i.get("quote")
                if q and body is None:
                    errs.append(f"{who}: data/text/{c['id']}.json が無いので引用を確かめられない")
                elif q and norm(q) not in body:
                    (errs if changed is None or f"data/topic/{f.name}" in changed else notes).append(f"{who}: 引用が原文に無い「{q[:40]}…」")
    for cid in listed:
        if not (TOPIC / f"{cid}.json").exists():
            errs.append(f"index.json: {cid}.json が無い")
    for n in notes:
        print(f"注意（この PR では変えていないカード。書類が新しくなったので更新が要る）: {n}")
    if errs:
        print("\n".join(errs))
        sys.exit(1)
    print(f"OK: {len(listed)} 枚のカードを確認しました")


if __name__ == "__main__":
    main()
