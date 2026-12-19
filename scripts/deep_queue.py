"""企業の深掘り（data/deep/<id>.json）を作る順番 data/deep/queue.txt を作る。

順番（ユーザー指定: 建設・ハウスメーカーから始めて、最終的には全社。
2026-12-19「建設ハウス以外も分析したい」→ 1日10社（朝夕5社ずつ）の半分を建設・ハウス、半分を他業種に）:
  建設の列
    1. 日本のゼネコン・ハウスメーカー（建設業の gc / home、vocab の home.include）
    2. 日本の残りの建設業（設備工事・土木・専門工事）
    3. 米国の建設業（ホームビルダー・設備工事など）と重点38社の米国企業
  他業種の列
    P. プラント・エンジニアリング（建設業の sub=plant、日米。方針で建設・ハウスの次の優先）
    4. 残り全社を業種が偏らないように順繰り: 東証33業種ごとに 日本1位・米国1位・日本2位… と並べ、
       業種内の順位が小さい順（同じ順位は売上の大きい順）。不動産（8050）は方針で後回しのため3巡目から。
  queue.txt は作成済みの会社を先頭にまとめ、残りの2列を5社ずつ交互に並べる（定期タスクが1回5社ずつ上から取るので、
  朝夕で建設と他業種が交互になる。1回が5社未満で終わるとずれるので、ずれたら作り直す）。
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
    plant = by({x["id"] for x in con if x.get("sub") == "plant"} - set(p1))
    p2 = by(({x["id"] for x in con if x["mk"] == "jp"} | {c["id"] for c in W["companies"] if c["market"] == "jp" and c["id"] in cos}) - set(p1) - set(plant))
    p3 = by(({x["id"] for x in con if x["mk"] == "us"} | {i for i in watch_us if i in cos}) - set(plant))
    done = set(p1) | set(p2) | set(p3) | set(plant)
    # 他業種: 業種ごとに 日本1位・米国1位・日本2位… と並べ、その「業種内の順位」で順繰り
    rest = [i for i in cos if i not in done]
    rank = {}
    for s in {cos[i]["s"] for i in rest}:
        jp = by({i for i in rest if cos[i]["s"] == s and cos[i]["mk"] == "jp"})
        us = by({i for i in rest if cos[i]["s"] == s and cos[i]["mk"] != "jp"})
        seq = [x for pair in zip(jp, us) for x in pair] + jp[len(us):] + us[len(jp):]
        late = 4 if s == "8050" else 0  # 不動産は方針で後回し（3巡目から）
        for r, i in enumerate(seq):
            rank[i] = r + late
    p4 = sorted(rank, key=lambda i: (rank[i], -yen(cos[i])))
    con_q = [("1", i) for i in p1] + [("2", i) for i in p2] + [("3", i) for i in p3]
    oth_q = [("P", i) for i in plant] + [("4", i) for i in p4]
    # すでに data/deep にある会社は先頭にまとめ、残りを5社ずつ交互に（毎回の5社がどちらかの列にそろうように）
    have = lambda i: os.path.exists(D("deep", f"{i}.json"))
    q = [x for x in con_q + oth_q if have(x[1])]
    con_q = [x for x in con_q if not have(x[1])]
    oth_q = [x for x in oth_q if not have(x[1])]
    for k in range(0, max(len(con_q), len(oth_q)), 5):
        q += con_q[k:k + 5] + oth_q[k:k + 5]
    lines = ["# 企業の深掘りを作る順番（scripts/deep_queue.py が作る。手で直さない）",
             "# 建設・ハウス（段1〜3）と他業種（段P=プラント、段4=業種を順繰り）を5社ずつ交互。上から、まだ data/deep に無い会社を取る",
             "# 段\tID\t会社名\t売上（億円・円換算）"]
    lines += [f"{n}\t{i}\t{cos[i]['name']}\t{round(yen(cos[i]) / 1e8):,}" for n, i in q]
    open(D("deep", "queue.txt"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print({"段1": len(p1), "段2": len(p2), "段3": len(p3), "段P": len(plant), "段4": len(p4)})


if __name__ == "__main__":
    main()
