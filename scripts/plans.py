#!/usr/bin/env python3
"""中計（中期経営計画）の目標と実績を、有価証券報告書の「経営方針・経営環境及び対処すべき課題等」から機械で抜き出す。

手厚い深掘り（data/deep/、Claude が資料を読んで手で書く）が無い会社のための簡易版。トークンは使わない。

    python scripts/plans.py --minutes 60      # 日本の全上場企業（建設業を先に。読んだ書類は読み直さない）
    python scripts/plans.py --dump 300        # 調査用: 300社分の本文をログに出す（抜き出しの改良用）
"""
from __future__ import annotations

import argparse
import base64
import gzip
import io
import json
import os
import random
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import plan_extract as X  # noqa: E402

U = F.DATA / "u"
PLAN = U / "plan"
log = F.log
PLAN_V = 1  # 抜き出し方（plan_extract.py）を変えたら上げる → 全社の有報を読み直す
POLICY = F.JP_TEXT["policy"]


def policy_text(doc: str) -> str:
    """有報の「経営方針・経営環境及び対処すべき課題等」の本文。表の列を残すため、CSV（表が崩れる）ではなく
    XBRL 一式（type=1）のインスタンスにある HTML から読む。"""
    q = urllib.parse.urlencode({"type": 1, "Subscription-Key": F.edinet_key()})
    blob = F.http_get(f"{F.EDINET}/documents/{doc}?{q}", timeout=180)
    if not blob.startswith(b"PK"):
        raise RuntimeError(f"XBRL を取得できません: {blob[:120]!r}")
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        inst = [n for n in z.namelist() if "PublicDoc/" in n and n.endswith(".xbrl") and "/jpcrp" in n]
        if not inst:
            return ""
        for _, el in ET.iterparse(io.BytesIO(z.read(inst[0]))):
            if el.tag.endswith("}" + POLICY.split(":")[1]) and (el.text or "").strip():
                return html_with_cells(el.text)
            el.clear()
    return ""


def html_with_cells(h: str) -> str:
    """本文 HTML → 文字。表は、セルの区切りを「｜」、行の終わりを「¶」で残す（列を見分けるため）。"""
    h = re.sub(r"(?i)</t[dh]\s*>", " ｜ \\g<0>", h)
    h = re.sub(r"(?i)</tr\s*>", " ¶ \\g<0>", h)
    return F.html_to_text(h)


def dump(n: int):
    """調査用: 無作為に選んだ n 社の経営方針の本文を、gzip+base64 でログに出す。"""
    comp = F.read_json(U / "companies.json", None)
    st = F.read_json(U / "state.json", {})
    jp = [c for c in comp["companies"] if c["market"] == "jp" and ((st.get("jp_docs") or {}).get(c["code"]) or {}).get("120")]
    random.Random(7).shuffle(jp)
    out = {}
    for c in jp[:n]:
        d = st["jp_docs"][c["code"]]["120"]
        try:
            out[c["id"]] = {"doc": d["doc"], "policy": policy_text(d["doc"])}
        except Exception as e:  # noqa: BLE001
            log(f"[中計] {c['id']} 失敗: {e}")
        time.sleep(0.3)
    blob = base64.b64encode(gzip.compress(json.dumps(out, ensure_ascii=False).encode("utf-8"))).decode()
    print("@@DUMP-BEGIN", len(out), flush=True)
    for i in range(0, len(blob), 4000):
        print("@@" + blob[i:i + 4000], flush=True)
    print("@@DUMP-END", flush=True)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=float(os.environ.get("MINUTES") or 60))
    ap.add_argument("--dump", type=int)
    a = ap.parse_args(argv)
    if a.dump:
        dump(a.dump)
        return
    run(a.minutes)


def run(minutes: float):
    """日本の全上場企業の最新の有報から抜き出す。建設業を先に、まだ読んでいない会社から。"""
    deadline = time.time() + minutes * 60
    comp = F.read_json(U / "companies.json", None)
    st = F.read_json(U / "state.json", {})
    docs = st.get("jp_docs") or {}
    PLAN.mkdir(parents=True, exist_ok=True)
    todo = []
    for c in comp["companies"]:
        d = (docs.get(c.get("code")) or {}).get("120") if c["market"] == "jp" else None
        if not d:
            continue
        old = F.read_json(PLAN / f"{c['id']}.json", {}) or {}
        if old.get("doc") == d["doc"] and old.get("v") == PLAN_V:
            continue
        todo.append((c["sector"] != "2050", bool(old), c, d))
    todo.sort(key=lambda x: x[:2])
    log(f"[中計] 未処理 {len(todo)} 社")
    n = 0
    for _, _, c, d in todo:
        if time.time() > deadline:
            log(f"[中計] 時間切れ。残り {len(todo) - n} 社は次回")
            break
        try:
            raw = policy_text(d["doc"])
        except Exception as e:  # noqa: BLE001
            log(f"[中計] {c['id']} {d['doc']} 失敗: {e}")
            continue
        r = X.extract(raw) if raw else {"has_plan": False, "targets": []}
        F.write_json(PLAN / f"{c['id']}.json", {"v": PLAN_V, "doc": d["doc"], "filed": d["submitted"][:10], "desc": d.get("desc"),
                                                 "url": f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{d['doc']}", **r}, compact=True)
        n += 1
        if n % 200 == 0:
            log(f"[中計] {n} 社")
        time.sleep(0.3)
    log(f"[中計] 今回 {n} 社")
    write_index()


def write_index():
    """一覧（質問欄の「中計の目標に届きそうな会社は？」などに使う）と、カバー率の記録。"""
    rows, n_plan, n_tg = {}, 0, 0
    for p in sorted(PLAN.glob("*_*.json")):
        d = F.read_json(p, {}) or {}
        tg = d.get("targets") or []
        n_plan += bool(d.get("has_plan"))
        n_tg += bool(tg)
        if d.get("has_plan") or tg:
            rows[p.stem] = {"name": d.get("name"), "final": d.get("final"),
                            "t": [[x["key"], x["value"], x["unit"], x.get("qual", ""), x.get("when")] for x in tg]}
    total = len(list(PLAN.glob("*_*.json")))
    F.write_json(PLAN / "index.json", {"read": total, "with_plan": n_plan, "with_targets": n_tg, "v": PLAN_V, "companies": rows}, compact=True)
    log(f"[中計] 読んだ {total} 社 / 中計に触れている {n_plan} 社 / 数値目標を抜き出せた {n_tg} 社")


if __name__ == "__main__":
    main()
