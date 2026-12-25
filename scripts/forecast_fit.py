"""未来予測の係数を、過去の決算から決める（通信なし）。

data/u/view/*.json（日米 約8,800社の通期・期中の決算）を読み、
「ある期の決算が出た時点（＋その後の期中決算）で分かっている数字」から
「1〜3年後の売上・利益率」を当てる式を、中央値に合わせる回帰で求めて data/forecast/model.json に書く。

- 売上: 年あたりの伸び（対数）を、前期の伸び・3年平均の伸び・同じ国と業種の伸びの中央値・
  今期に入ってからの期中決算の前年同期比（あれば）で説明する。予測の年数ごとに別の式（直接予測）。
- 利益率: 直近の利益率・5年平均・同じ国と業種の中央値で説明する（年数ごと）。
- 幅: 外れ方（残差）を会社ごとの売上のぶれ（過去の伸びの標準偏差）で割った値の 10%・90% 点。
- 当たり具合: 2023年までの決算で式を作り、2024年以降の実績で答え合わせした結果を一緒に書く
  （「去年と同じ伸びが続く」「売上が横ばい」という素朴な予想と比べる）。

使い方: python3 scripts/forecast_fit.py [--refit]（式は4週間ごとに作り直す）
"""
import glob
import json
import math
import os
import statistics as stt
import sys
from collections import defaultdict
from datetime import date

import numpy as np

from fetch import payout_ratio

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAP = 0.5  # 対数の伸びの上下限（M&A などの跳ねを抑える）
H = (1, 2, 3)
TEST_FROM = 2024  # この年以降に終わった期を答え合わせに使う


def d(s):
    return date.fromisoformat(s[:10])


def clip(x, lo=-CAP, hi=CAP):
    return max(lo, min(hi, x))


def lg(a, b):
    return clip(math.log(a / b)) if a and b and a > 0 and b > 0 else None


def margin(r):
    p = r.get("operating_income")
    if p is None:
        p = r.get("pretax_income")
    return clip(p / r["revenue"], -0.5, 0.6) if p is not None and r.get("revenue") else None


def dmargin(cur, prev):
    """期中の利益率の前年同期からの変化（営業利益、無ければ税引前利益）"""
    for k in ("operating_income", "pretax_income"):
        if all(x.get(k) is not None for x in cur + prev):
            a = sum(x[k] for x in cur) / sum(x["revenue"] for x in cur)
            b = sum(x[k] for x in prev) / sum(x["revenue"] for x in prev)
            return clip(a - b, -0.3, 0.3)
    return None


def ytd_growth(v, fy_end, nxt_end):
    """fy_end の翌日から nxt_end（含まない）までに終わった期中決算の、前年同期比（対数）と経過月数。
    日本は累計（3・6・9か月）、米国は四半期ごと（3か月）なので足し合わせる。複数あれば月数の多い方から全部返す。"""
    it = [x for x in v.get("interim", []) if x.get("revenue") and x.get("months")]
    near = lambda a, b: abs((d(a) - d(b)).days) <= 20
    one_year_before = lambda e: date(d(e).year - 1, d(e).month, min(d(e).day, 28)).isoformat()
    out = []
    cur = [x for x in it if d(fy_end) < d(x["end"]) < d(nxt_end)] if nxt_end else [x for x in it if d(x["end"]) > d(fy_end)]
    if not cur:
        return out
    if v["market"] == "jp" or any(x["months"] > 3 for x in cur):
        for x in sorted(cur, key=lambda x: -x["months"]):
            if x["months"] > 9:
                continue
            prev = [y for y in it if y["months"] == x["months"] and near(y["end"], one_year_before(x["end"]))]
            if prev and prev[0]["revenue"] > 0:
                g = lg(x["revenue"], prev[0]["revenue"])
                if g is not None:
                    out.append({"g": g, "f": x["months"] / 12, "dm": dmargin([x], prev)})
    else:
        q = sorted([x for x in cur if x["months"] == 3], key=lambda x: x["end"])[:3]
        for k in range(len(q), 0, -1):
            qs = q[:k]
            ps = [next((y for y in it if y["months"] == 3 and near(y["end"], one_year_before(x["end"]))), None) for x in qs]
            if all(ps):
                g = lg(sum(x["revenue"] for x in qs), sum(p["revenue"] for p in ps))
                if g is not None:
                    out.append({"g": g, "f": k / 4, "dm": dmargin(qs, ps)})
    return out


def load():
    cos = []
    for f in sorted(glob.glob(os.path.join(ROOT, "data/u/view/*.json"))):
        v = json.load(open(f))
        if v.get("unlisted"):  # 非上場企業は式作りにも予測にも入れない（scripts/unlisted.py）
            continue
        a = sorted([r for r in v.get("annual", []) if r.get("revenue") and r["revenue"] > 0], key=lambda r: r["end"])
        # 決算期の変更などで間隔が 10〜14か月でない年は、そこで系列を切る
        keep = []
        for r in a:
            if keep and not (300 <= (d(r["end"]) - d(keep[-1]["end"])).days <= 430):
                keep = []
            keep.append(r)
        if len(keep) >= 3:
            cos.append((v, keep))
    return cos


def features(v, a, i, sec_g, sec_m):
    """a[i] の決算が出た時点の手がかり"""
    g = [lg(a[k]["revenue"], a[k - 1]["revenue"]) for k in range(1, i + 1)]
    g = [x for x in g if x is not None]
    if not g:
        return None
    g1 = g[-1]
    c3 = sum(g[-3:]) / len(g[-3:])
    vol = stt.pstdev(g[-6:]) if len(g[-6:]) >= 2 else 0.1
    ms = [margin(r) for r in a[max(0, i - 4): i + 1]]
    ms = [m for m in ms if m is not None]
    key = (v["market"], v["sector"], d(a[i]["end"]).year)
    mv = stt.pstdev(ms) if len(ms) >= 2 else 0.03
    return {"id": v["id"], "mvol": max(0.005, min(0.2, mv)), "g1": g1, "c3": c3, "sg": sec_g.get(key, 0.03), "vol": max(0.03, min(0.4, vol)),
            "m0": margin(a[i]), "m5": sum(ms) / len(ms) if ms else None, "sm": sec_m.get((v["market"], v["sector"]), 0.06)}


def lsq(X, y, it=40):
    """中央値に合わせる回帰（外れ値に引っ張られにくい。重みを付け直す最小二乗で近似）"""
    X, y = np.array(X), np.array(y)
    w, *_ = np.linalg.lstsq(X, y, rcond=None)
    for _ in range(it):
        r = np.abs(y - X @ w)
        sw = 1 / np.sqrt(np.maximum(r, 1e-4))
        w, *_ = np.linalg.lstsq(X * sw[:, None], y * sw, rcond=None)
    return w


def sig(x, n=4):
    return None if x is None else float(f"{x:.{n}g}")


def r4(x):
    return None if x is None else round(x, 4)


def path_of(F, y, M, X_rev, sec_g):
    """1〜3年後の売上（直近=1 とした倍率）と 10%/90% の幅、利益率"""
    p1 = float(np.dot(M["rev1"]["w"], X_rev(F, None)))
    p1y = float(np.dot(M["rev1y"]["w"], X_rev(F, y))) if y and "rev1y" in M else None
    out = {"mid": [], "lo": [], "hi": [], "m": [], "mlo": [], "mhi": []}
    for h in H:
        m = M[f"rev{h}"]
        tot = h * float(np.dot(m["w"], X_rev(F, None)))
        lo, hi = tot + h * m["z10"] * F["vol"], tot + h * m["z90"] * F["vol"]
        if p1y is not None:  # 1年目を期中の数字を使った式に置き換え、幅も1年目の分は狭める
            my = M["rev1y"]
            lo1, hi1 = p1 + m["z10"] * F["vol"], p1 + m["z90"] * F["vol"]
            tot += p1y - p1
            lo = tot + (lo - (tot - p1y + p1)) * (h - 1) / h + (my["z10"] * F["vol"]) / h if h > 1 else p1y + my["z10"] * F["vol"]
            hi = tot + (hi - (tot - p1y + p1)) * (h - 1) / h + (my["z90"] * F["vol"]) / h if h > 1 else p1y + my["z90"] * F["vol"]
        out["mid"].append(math.exp(tot)); out["lo"].append(math.exp(min(lo, tot))); out["hi"].append(math.exp(max(hi, tot)))
        if F["m0"] is not None:
            mm = M[f"mar{h}"]
            if h == 1 and y and y.get("dm") is not None and "mar1y" in M:
                mm = M["mar1y"]; mh = F["m0"] + mm["w"][0] * y["dm"]
            else:
                mh = F["m0"] + mm["w"][0] * ((F["m5"] if F["m5"] is not None else F["m0"]) - F["m0"]) + mm["w"][1] * (F["sm"] - F["m0"])
            out["m"].append(mh); out["mlo"].append(mh + mm["e10"] * F["mvol"]); out["mhi"].append(mh + mm["e90"] * F["mvol"])
    return out, p1, p1y


def dumps_rows(head, rows):
    """1社1行の JSON（新しい決算が出た会社の行だけが変わるので、git の差分が小さい）"""
    h = json.dumps(head, ensure_ascii=False, separators=(",", ":"))[:-1]
    return h + ',"rows":[\n' + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in rows) + "\n]}\n"


def write_all(cos, M, sec_g, sec_m, X_rev):
    """いまの時点の予測を全社ぶん data/forecast/all.json に書く（一覧・質問欄・会社ページが読む）"""
    rows = []
    for v, a in cos:
        i = len(a) - 1
        sg = {**sec_g}
        key = (v["market"], v["sector"], d(a[i]["end"]).year)
        if key not in sg:
            sg[key] = sec_g.get((v["market"], v["sector"], key[2] - 1), 0.03)
        F = features(v, a, i, sg, sec_m)
        if not F:
            continue
        ys = [y for y in ytd_growth(v, a[i]["end"], (date.fromisoformat(a[i]["end"][:10]).replace(year=d(a[i]["end"]).year + 1)).isoformat())]
        y = max(ys, key=lambda y: y["f"]) if ys else None
        P, p1, p1y = path_of(F, y, M, X_rev, sg)
        last = a[i]
        pk = "op" if last.get("operating_income") is not None else "pt" if last.get("pretax_income") is not None else None
        prof = last.get("operating_income") if pk == "op" else last.get("pretax_income") if pk == "pt" else None
        # 純利益 ÷ 利益（直近3年の中央値）、配当性向（直近3年の中央値）
        rat = [r["net_income"] / (r.get("operating_income") if pk == "op" else r.get("pretax_income")) for r in a[-3:]
               if r.get("net_income") is not None and (r.get("operating_income") if pk == "op" else r.get("pretax_income")) not in (None, 0)
               and (r.get("operating_income") if pk == "op" else r.get("pretax_income")) > 0]
        ni_ratio = max(0.0, min(1.2, stt.median(rat))) if rat else None
        po = [p for p in map(payout_ratio, a[-3:]) if p is not None and 0 <= p <= 2]  # 連結（分割を調整ずみ）
        # 期末後に株式分割した会社は EPS だけが分割後の株数なので、株数も EPS に合わせる（予測の1株利益が実績と同じ基準になる）
        imp = last["net_income"] / last["eps"] if last.get("eps") and last.get("net_income") else None
        sh = last.get("shares") or imp
        if v["market"] == "jp" and imp and sh and imp > 0 and not 0.25 <= imp / sh <= 1.3:
            sh = imp
        # この会社で、過去の各期に1年後を当てていたら（同じ式・期中の数字なし）
        hist = []
        for j in range(1, len(a) - 1):
            Fj = features(v, a, j, sec_g, sec_m)
            if Fj:
                pj = float(np.dot(M["rev1"]["w"], X_rev(Fj, None)))
                hist.append([a[j + 1]["end"][:7], sig(a[j]["revenue"] * math.exp(pj)), sig(a[j]["revenue"] * math.exp(pj + M["rev1"]["z10"] * Fj["vol"])),
                             sig(a[j]["revenue"] * math.exp(pj + M["rev1"]["z90"] * Fj["vol"])), sig(a[j + 1]["revenue"])])
        rows.append({"id": v["id"], "n": v["name"], "mk": v["market"], "s": v["sector"], "c": v.get("currency"), "fy": last["end"][:10],
                     "r0": sig(last["revenue"]), "pk": pk, "p0": sig(prof), "ni0": sig(last.get("net_income")), "eps0": last.get("eps"), "dps0": last.get("dps_adj", last.get("dps")),
                     "sh": sig(sh, 6), "nir": r4(ni_ratio), "po": r4(stt.median(po)) if po else None,
                     "x": [r4(F["g1"]), r4(F["c3"]), r4(sg.get(key)), r4(F["vol"]), r4(F["m0"]), r4(F["m5"]), r4(F["sm"])],
                     "y": [r4(y["g"]), round(y["f"], 2), r4(y["dm"])] if y else None,
                     "g": [r4(x) for x in P["mid"]], "lo": [r4(x) for x in P["lo"]], "hi": [r4(x) for x in P["hi"]],
                     "m": [r4(x) for x in P["m"]], "mlo": [r4(x) for x in P["mlo"]], "mhi": [r4(x) for x in P["mhi"]], "bt": hist[-6:]})
    # 一覧用（軽く）: 全社を1ファイルに。会社ページ用（詳しく）: 業種ごとのファイル
    FIELDS = {"g/lo/hi": "1〜3年後の売上（直近の通期＝1）と 10%/90% の幅", "m/mlo/mhi": "1〜3年後の利益率（pk=op 営業利益、pt 税引前利益）",
              "x": "手がかり: 前期の伸び, 3年平均の伸び, 同じ国・業種の伸びの中央値, 売上のぶれ, 直近の利益率, 5年平均の利益率, 業種の利益率の中央値（伸びは対数）",
              "y": "今期の期中決算: 前年同期比（対数）, 経過した割合, 利益率の変化", "nir": "純利益÷利益（直近3年の中央値）", "po": "配当性向（直近3年の中央値）",
              "bt": "過去の答え合わせ: [当てる期, 予測, 10%点, 90%点, 実績]"}
    made = max(r["fy"] for r in rows)  # 日付が毎日変わって全ファイルが差分にならないよう、最新の決算期を入れる
    light = [[r["id"], r["n"], r["mk"], r["s"], r["c"], r["r0"], *[round(x, 3) for x in r["g"]], r["m"][0] if r["m"] else None, r["m"][2] if r["m"] else None,
              r["x"][4], 1 if r["y"] else 0, r["fy"]] for r in rows]
    with open(os.path.join(ROOT, "data/forecast/all.json"), "w") as f:
        f.write(dumps_rows({"made": made, "cols": ["id", "name", "market", "sector", "currency", "revenue", "g1", "g2", "g3", "m1", "m3", "m0", "ytd", "fy_end"]}, light))
    by = defaultdict(list)
    for r in rows:
        by[r["s"]].append(r)
    os.makedirs(os.path.join(ROOT, "data/forecast/s"), exist_ok=True)
    for sec, rs in by.items():
        with open(os.path.join(ROOT, f"data/forecast/s/{sec}.json"), "w") as f:
            f.write(dumps_rows({"made": made, "fields": FIELDS}, rs))


def main():
    cos = load()
    # 同じ国・業種・年の伸びの中央値、国・業種の利益率の中央値
    gs, ms = defaultdict(list), defaultdict(list)
    for v, a in cos:
        for k in range(1, len(a)):
            x = lg(a[k]["revenue"], a[k - 1]["revenue"])
            if x is not None:
                gs[(v["market"], v["sector"], d(a[k]["end"]).year)].append(x)
        m = margin(a[-1])
        if m is not None:
            ms[(v["market"], v["sector"])].append(m)
    sec_g = {k: stt.median(x) for k, x in gs.items() if len(x) >= 5}
    sec_m = {k: stt.median(x) for k, x in ms.items() if len(x) >= 5}

    # 学習用の組を作る
    rows = []  # (year_of_target, h, feats, target_g, target_m, ytd or None)
    for v, a in cos:
        for i in range(1, len(a)):
            F = features(v, a, i, sec_g, sec_m)
            if not F:
                continue
            ytds = ytd_growth(v, a[i]["end"], a[i + 1]["end"] if i + 1 < len(a) else None)
            for h in H:
                if i + h >= len(a):
                    break
                tg = lg(a[i + h]["revenue"], a[i]["revenue"])
                if tg is None:
                    continue
                tg = clip(tg / h)
                tm = margin(a[i + h])
                yr = d(a[i + h]["end"]).year
                rows.append((yr, h, F, tg, tm, None))
                for y in ytds:
                    rows.append((yr, h, F, tg, tm, y))

    def X_rev(F, y):
        x = [1.0, F["g1"], F["c3"], F["sg"]]
        return x + ([y["g"], y["g"] * y["f"]] if y else [])

    def X_mar(F):
        # 直近の利益率からの変化を、5年平均・業種の中央値との差で説明する（切片なし）
        return [F["m5"] - F["m0"], F["sm"] - F["m0"]]

    def fit(rs):
        out = {}
        for h in H:
            for wy in (False, True):
                sub = [r for r in rs if r[1] == h and (r[5] is not None) == wy]
                if len(sub) < 200:
                    continue
                w = lsq([X_rev(r[2], r[5]) for r in sub], [r[3] for r in sub])
                z = sorted((r[3] - float(np.dot(w, X_rev(r[2], r[5])))) / r[2]["vol"] for r in sub)
                out[f"rev{h}{'y' if wy else ''}"] = {"w": [round(float(x), 4) for x in w], "n": len(sub),
                                                      "z10": round(z[len(z) // 10], 3), "z90": round(z[len(z) * 9 // 10], 3)}
            sub = [r for r in rs if r[1] == h and r[5] is None and r[2]["m0"] is not None and r[2]["m5"] is not None and r[4] is not None]
            if len(sub) >= 200:
                # 利益率は「直近のまま」が強いので、外れの中央値が最も小さくなる戻りの強さを升目で探す
                A = np.array([X_mar(r[2]) for r in sub]); y = np.array([r[4] - r[2]["m0"] for r in sub])
                w = min(([a / 20, b / 20] for a in range(0, 13) for b in range(0, 5)), key=lambda w: float(np.median(np.abs(y - A @ np.array(w)))))
                e = sorted((r[4] - r[2]["m0"] - float(np.dot(w, X_mar(r[2])))) / r[2]["mvol"] for r in sub)
                out[f"mar{h}"] = {"w": [round(float(x), 4) for x in w], "n": len(sub), "e10": round(e[len(e) // 10], 3), "e90": round(e[len(e) * 9 // 10], 3)}
        # 期中の利益率の変化があるとき: 来期の利益率 = 直近 + w×(期中の前年同期からの変化)
        sub = [r for r in rs if r[1] == 1 and r[5] is not None and r[5]["dm"] is not None and r[2]["m0"] is not None and r[4] is not None]
        if len(sub) >= 200:
            y = np.array([r[4] - r[2]["m0"] for r in sub]); A = np.array([r[5]["dm"] for r in sub])
            w = min((a / 20 for a in range(0, 25)), key=lambda w: float(np.median(np.abs(y - A * w))))
            e = sorted((y - A * w) / np.array([r[2]["mvol"] for r in sub]))
            out["mar1y"] = {"w": [w], "n": len(sub), "e10": round(float(e[len(e) // 10]), 3), "e90": round(float(e[len(e) * 9 // 10]), 3)}
        return out

    # 式は4週間ごとに作り直す（毎日作り直すと全社の数字が少しずつ動き、data/ の差分が大きくなるため）。
    # 間の日は前回の式のまま、新しい決算が出た会社の予測だけが変わる。--refit で今すぐ作り直す
    mp = os.path.join(ROOT, "data/forecast/model.json")
    if os.path.exists(mp) and "--refit" not in sys.argv:
        old = json.load(open(mp))
        if (date.today() - date.fromisoformat(old["made"])).days < 28:
            write_all(cos, old["model"], sec_g, sec_m, X_rev)
            print(f"式は {old['made']} のものを使い、予測だけ書き直しました")
            return

    # 答え合わせ: 2023年までで作った式で、2024年以降を当てる
    # 期中の数字がある組は最近の数年にしか無いので、年ではなく会社で半分に分けて答え合わせする
    half = lambda r: sum(map(ord, r[2]["id"])) % 2 == 0
    train = [r for r in rows if (r[0] < TEST_FROM if r[5] is None else half(r))]
    test = [r for r in rows if (r[0] >= TEST_FROM if r[5] is None else not half(r))]
    M0 = fit(train)
    bt = {}
    for h in H:
        for wy in (False, True):
            k = f"rev{h}{'y' if wy else ''}"
            sub = [r for r in test if r[1] == h and (r[5] is not None) == wy]
            if k not in M0 or not sub:
                continue
            m = M0[k]
            err, naive, flat, inband = [], [], [], 0
            for r in sub:
                p = float(np.dot(m["w"], X_rev(r[2], r[5])))
                act = r[3] * h
                err.append(abs(math.exp(p * h) - math.exp(act)))
                naive.append(abs(math.exp(r[2]["g1"] * h) - math.exp(act)))
                flat.append(abs(1 - math.exp(act)))
                lo, hi = p + m["z10"] * r[2]["vol"], p + m["z90"] * r[2]["vol"]
                inband += lo <= r[3] <= hi
            bt[k] = {"n": len(sub), "mae": round(stt.median(err), 4), "naive": round(stt.median(naive), 4),
                     "flat": round(stt.median(flat), 4), "inband": round(inband / len(sub), 3)}
        if h == 1 and "mar1y" in M0:
            sub = [r for r in test if r[1] == 1 and r[5] is not None and r[5]["dm"] is not None and r[2]["m0"] is not None and r[4] is not None]
            e = [abs(r[2]["m0"] + M0["mar1y"]["w"][0] * r[5]["dm"] - r[4]) for r in sub]
            e0 = [abs(r[2]["m0"] - r[4]) for r in sub]
            if sub:
                bt["mar1y"] = {"n": len(sub), "mae": round(stt.median(e), 4), "naive": round(stt.median(e0), 4)}
        k = f"mar{h}"
        sub = [r for r in test if r[1] == h and r[5] is None and r[2]["m0"] is not None and r[2]["m5"] is not None and r[4] is not None]
        if k in M0 and sub:
            e = [abs(r[2]["m0"] + float(np.dot(M0[k]["w"], X_mar(r[2]))) - r[4]) for r in sub]
            e0 = [abs(r[2]["m0"] - r[4]) for r in sub]
            def inb(r):
                mh = r[2]["m0"] + float(np.dot(M0[k]["w"], X_mar(r[2])))
                return mh + M0[k]["e10"] * r[2]["mvol"] <= r[4] <= mh + M0[k]["e90"] * r[2]["mvol"]
            bt[k] = {"n": len(sub), "mae": round(stt.median(e), 4), "naive": round(stt.median(e0), 4), "inband": round(sum(map(inb, sub)) / len(sub), 3)}

    M = fit(rows)
    out = {"made": date.today().isoformat(), "companies": len(cos), "samples": len(rows), "test_from": TEST_FROM, "test_note": "期中の数字を使う式（yつき）は、会社を半分に分けて片方で作り、もう片方で答え合わせ",
           "note": "売上は年あたりの対数の伸び。rev{h}: 1, 前期の伸び, 3年平均, 業種の伸び（yつきは + 期中の前年同期比, 期中×経過割合）。mar{h}: 直近の利益率 + w0×(5年平均−直近) + w1×(業種の中央値−直近)。e10/e90 はその外れ÷会社の利益率のぶれ の10%/90%点。z10/z90 は残差÷会社の売上のぶれ の10%/90%点。",
           "model": M, "backtest": bt}
    os.makedirs(os.path.join(ROOT, "data/forecast"), exist_ok=True)
    write_all(cos, M, sec_g, sec_m, X_rev)
    with open(os.path.join(ROOT, "data/forecast/model.json"), "w") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: out[k] for k in ("companies", "samples", "backtest")}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
