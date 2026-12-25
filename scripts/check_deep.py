"""data/deep/<id>.json（企業の深掘り: 中計・DX）の形を点検する。

  python3 scripts/check_deep.py
- 必須の項目、会社IDと決算データの存在、出典URL、targets の形を見る。
- 実績（actual）に書いた億円の数字が、決算データの最新期の売上・営業利益・純利益のどれかと
  ±1億円で一致するかを見る（ラベルに売上高・営業利益・純利益を含む行だけ）。
- ma（M&A の歩み）の形と出典を見る。2026-12-26 以降に読んだ会社は ma か no_ma（無いときの説明）が必須。
- --no-ma を付けると、ma（M&A の歩み）がまだ無い会社を並べるだけ。
- --changed <「状態<TAB>ファイル名」の一覧> を付けると、一覧に無い会社の問題は「注意」に留める
  （決算データが新しい期になって古い深掘りが合わなくなっても、関係の無い PR の自動マージを止めないため）。
"""
import json, os, re, sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
DEEP = os.path.join(ROOT, "data", "deep")


def oku(s):
    """「5兆5,769億円」「3,414億円」→ 億円の数。読めなければ None"""
    m = re.fullmatch(r"(?:(\d+)兆)?([\d,]+)?億円", (s or "").strip())
    if not m or not (m.group(1) or m.group(2)):
        return None
    return int(m.group(1) or 0) * 10000 + int((m.group(2) or "0").replace(",", ""))


def view_of(i):
    for p in (("data", "view"), ("data", "u", "view")):
        f = os.path.join(ROOT, *p, f"{i}.json")
        if os.path.exists(f):
            return json.load(open(f, encoding="utf-8"))
    return None


def no_ma():
    """ma も no_ma もまだ無い作成済みの会社を、queue.txt の順に並べる"""
    for line in open(os.path.join(DEEP, "queue.txt"), encoding="utf-8"):
        i = (line.split() or ["#"])[0]
        p = os.path.join(DEEP, f"{i}.json")
        if not i.startswith("#") and os.path.exists(p):
            d = json.load(open(p, encoding="utf-8"))
            if not d.get("ma") and not d.get("no_ma"): print(i, d.get("name"))


def main():
    if sys.argv[1:] == ["--no-ma"]:
        return no_ma()
    bad = 0
    changed = {x.split("\t", 1)[-1] for x in open(sys.argv[2], encoding="utf-8").read().splitlines()} if sys.argv[1:2] == ["--changed"] else None
    files = sorted(f for f in os.listdir(DEEP) if f.endswith(".json"))
    for f in files:
        err = []
        try:
            d = json.load(open(os.path.join(DEEP, f), encoding="utf-8"))
        except Exception as e:
            print(f"NG {f}: JSON が読めない {e}"); bad += 1; continue
        i = f[:-5]
        if d.get("id") != i: err.append("id がファイル名と違う")
        for k in ("name", "by", "read", "headline", "takeaways"):
            if not d.get(k): err.append(f"{k} が無い")
        if not d.get("plan") and not d.get("no_plan"): err.append("plan か no_plan のどちらかが要る")
        v = view_of(i)
        if not v: err.append("決算データ（data/view か data/u/view）に無い会社")
        if v and not os.path.exists(os.path.join(ROOT, "data", "view", f"{i}.json")) and not d.get("one_liner"):
            err.append("重点38社以外は one_liner を書く")
        for part in ("plan", "dx"):
            P = d.get(part)
            if not P: continue
            if not P.get("summary"): err.append(f"{part}.summary が無い")
            src = P.get("src") or []
            if not src: err.append(f"{part}.src（出典）が無い")
            for s in src:
                if not str(s.get("url", "")).startswith("https://") or not s.get("label"): err.append(f"{part}.src の形がおかしい: {s}")
        if d.get("read", "") >= "2026-12-26" and not d.get("ma") and not d.get("no_ma"):
            err.append("ma（M&A の歩み）か no_ma（公表された M&A が見つからないときの説明）のどちらかが要る")
        M = d.get("ma")
        if M:
            for k in ("read", "style"):
                if not M.get(k): err.append(f"ma.{k} が無い")
            if not M.get("deals") and not M.get("holders"): err.append("ma は deals か holders が1件以上要る（無ければ no_ma に）")
            for part, need in (("deals", ("side", "target", "deal")), ("holders", ("who", "note"))):
                L = M.get(part) or []
                for x in L:
                    for k in need:
                        if not x.get(k): err.append(f"ma.{part} の {k} が無い: {x}")
                    if not re.fullmatch(r"\d{4}(-(0[1-9]|1[0-2]))?", str(x.get("date", ""))): err.append(f"ma.{part} の date は 2026-05 の形で: {x.get('date')}")
                    if not str(x.get("url", "")).startswith("https://") or not x.get("src"): err.append(f"ma.{part} の出典（url・src）が無い: {x.get('target') or x.get('who')}")
                if [str(x.get("date")) for x in L] != sorted((str(x.get("date")) for x in L), reverse=True): err.append(f"ma.{part} は新しい順に並べる")
            for x in M.get("holders") or []:
                if x.get("in_doc") and not re.fullmatch(r"[\d.]+%", str(x.get("after", ""))): err.append(f"ma.holders の in_doc を付けた行は after を 5.35% の形で: {x.get('who')}")
                if x.get("in_doc") and not re.fullmatch(r"\d{4}-\d\d", str(x.get("date", ""))): err.append(f"ma.holders の in_doc を付けた行は date に月まで: {x.get('who')}")
            for x in M.get("deals") or []:
                if x.get("side") not in ("買った", "売った", "買われた", "提携"): err.append(f"ma.deals の side は 買った・売った・買われた・提携: {x.get('side')}")
                if x.get("target_id") and not view_of(x["target_id"]): err.append(f"ma.deals の target_id が名簿に無い: {x['target_id']}")
        last = (v or {}).get("annual", [{}])[-1] if v else {}
        acts = {k: (last.get(k) or 0) / 1e8 for k in ("revenue", "operating_income", "net_income")}
        for t in (d.get("plan") or {}).get("targets", []):
            for k in ("label", "target"):
                if not t.get(k): err.append(f"targets の {k} が無い: {t}")
            a = oku(t.get("actual"))
            key = "revenue" if "売上" in t.get("label", "") else "operating_income" if "営業利益" in t.get("label", "") else "net_income" if "純利益" in t.get("label", "") else None
            aw = t.get("actual_when") or ""
            m = re.search(r"(\d{4})年(\d{1,2})月期", aw)
            other_period = "合計" in aw or "累計" in t.get("label", "") or bool(m and last.get("end") and not str(last["end"]).startswith(f"{m.group(1)}-{int(m.group(2)):02d}"))
            if a is not None and key and v and not other_period and v.get("currency", "JPY") == "JPY" and not re.search("海外|国際|米国|セグメント|事業", t["label"]):
                if abs(a - acts[key]) > 1.0:
                    err.append(f"実績 {t['label']} {t['actual']} が決算データの最新期 {acts[key]:,.0f}億円 と合わない（別の期なら actual_when を確認）")
        if err and changed is not None and f"data/deep/{f}" not in changed:
            print(f"注意 {f}（この PR では変えていない）"); [print("  -", e) for e in err]
        elif err:
            bad += 1; print(f"NG {f}"); [print("  -", e) for e in err]
        else:
            print(f"OK {f}")
    print(f"{len(files)}社, NG {bad}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
