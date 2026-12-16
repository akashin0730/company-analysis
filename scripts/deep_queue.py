"""企業の深掘り（data/deep/<id>.json）を作る順番 data/deep/queue.txt を作る。

順番（ユーザー指定: 建設・ハウスメーカーから始めて、最終的には全社）:
  1. 日本のゼネコン・ハウスメーカー（建設業の gc / home、vocab の home.include）
  2. 日本の残りの建設業（設備工事・土木・専門工事・プラント）
  3. 米国の建設業（ホームビルダー・設備工事など）と重点38社の米国企業
  4. 残り全社を、日米まとめて売上（円換算）の大きい順
各段の中も売上の大きい順。すでに data/deep/ にある会社も順番には残す（毎日の作業は「まだ無い会社」を上から取る）。

  python3 scripts/deep_queue.py        # queue.txt を作り直す
"""
import json, os

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
D = lambda *p: os.path.join(ROOT, "data", *p)


def main():
    O = json.load(open(D("onto", "index.json"), encoding="utf-8"))
    V = json.load(open(D("onto", "vocab.json"), encoding="utf-8"))
    fx = json.load(open(D("fx.json"), encoding="utf-8"))
    rate = fx["jpy"]
    W = json.load(open(D("watchlist.json"), encoding="utf-8"))
    def yen(x):
        r = x.get("rev") or 0
        k = rate.get(x.get("cur") or "JPY", 1 if (x.get("cur") or "JPY") == "JPY" else None)
        return r * k if k else 0
    cos = {x["id"]: x for x in O["companies"]}
    home_inc = set(V["groups"]["home"].get("include", []))
    home_exc = set(V["groups"]["home"].get("exclude", []))
    watch_us = {c["id"] for c in W["companies"] if c["market"] == "us"}
    by = lambda ids: sorted(ids, key=lambda i: -yen(cos[i]))
    con = [x for x in O["companies"] if x["s"] == "2050"]
    p1 = [x["id"] for x in con if x["mk"] == "jp" and x.get("sub") in ("gc", "home") and x["id"] not in home_exc] + [i for i in home_inc if i in cos]
    p1 += [c["id"] for c in W["companies"] if c["market"] == "jp" and c["sector"] in ("gc", "home") and c["id"] in cos]
    p1 = by(set(p1))
    p2 = by({x["id"] for x in con if x["mk"] == "jp"} | {c["id"] for c in W["companies"] if c["market"] == "jp" and c["id"] in cos} - set(p1))
    p3 = by({x["id"] for x in con if x["mk"] == "us"} | {i for i in watch_us if i in cos})
    done = set(p1) | set(p2) | set(p3)
    p4 = by({i for i in cos if i not in done})
    lines = ["# 企業の深掘りを作る順番（scripts/deep_queue.py が作る。手で直さない）", "# 段\tID\t会社名\t売上（億円・円換算）"]
    for n, ids in enumerate([p1, p2, p3, p4], 1):
        lines += [f"{n}\t{i}\t{cos[i]['name']}\t{round(yen(cos[i]) / 1e8):,}" for i in ids]
    open(D("deep", "queue.txt"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print({f"段{n}": len(x) for n, x in enumerate([p1, p2, p3, p4], 1)})


if __name__ == "__main__":
    main()
