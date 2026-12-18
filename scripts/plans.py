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
import json
import os
import random
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402

U = F.DATA / "u"
log = F.log
POLICY = F.JP_TEXT["policy"]


def policy_text(doc: str) -> str:
    for r in F.edinet_csv_rows(doc):
        if r["要素ID"] == POLICY and (r.get("値") or "").strip():
            return F.html_to_text(r["値"])
    return ""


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


if __name__ == "__main__":
    main()
