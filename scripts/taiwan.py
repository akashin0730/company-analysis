#!/usr/bin/env python3
"""台湾の上場企業（上市＝証券取引所、上櫃＝店頭市場）を集める。

    python scripts/taiwan.py              # 取得 → 画面用ファイル
    python scripts/taiwan.py --raw FILE   # 取ったものを FILE（.json.xz）に残す。すでにあれば通信しない

使うのは証券取引所（TWSE）と店頭市場（TPEx）が公開している OpenAPI だけで、キーは要らない。
決算は「いちばん新しい四半期（期首からの累計）」しか返らないので、取るたびに data/u/tw_hist.json へ四半期ごとに残す。
過去の年をまとめて出す公開資訊観測站（MOPS）は、robots.txt で自動の取得を断っているので使わない。
  data/u/tw.json       画面用の一覧（1社1行）。金額は百万台湾ドル
  data/u/tw_hist.json  四半期ごとの累計。{"2026Q3": {証券コード: [売上, 営業利益, 税引前利益, 純利益, 純資産]}}
ID は TW_＋証券コード（画面側で付ける）。日米の順位・業種の中央値・つながり・未来予測には混ぜない。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import lzma
import re
import sys
import time
import unicodedata
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import onto as O  # noqa: E402

U = F.DATA / "u"
log = F.log
TWSE, TPEX = "https://openapi.twse.com.tw/v1/", "https://www.tpex.org.tw/openapi/v1/"
MIN_ROWS = 1500  # これより少なければ、取り損ねとみて前のデータを残す
FORMS = ("ci", "basi", "bd", "fh", "ins", "mim")  # 一般・銀行・証券・金融持株・保険・その他（業態で列が違う）
API = {"info_l": TWSE + "opendata/t187ap03_L", "info_o": TPEX + "mopsfin_t187ap03_O", "rev_l": TWSE + "opendata/t187ap05_L", "rev_o": TPEX + "mopsfin_t187ap05_O",
       "px_l": TWSE + "exchangeReport/STOCK_DAY_ALL", "px_o": TPEX + "tpex_mainboard_quotes", "per_l": TWSE + "exchangeReport/BWIBBU_ALL", "per_o": TPEX + "tpex_mainboard_peratio_analysis",
       "big_l": TWSE + "opendata/t187ap02_L", "big_o": TPEX + "mopsfin_t187ap02_O",
       **{f"{n}_{m.lower()}_{k}": base.format(a, m, k) for n, a in (("is", "06"), ("bs", "07")) for m, base in (("L", TWSE + "opendata/t187ap{}_{}_{}"), ("O", TPEX + "mopsfin_t187ap{}_{}_{}")) for k in FORMS}}


def fetch_raw() -> dict:
    out = {}
    for k, url in API.items():
        for i in range(5):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=90) as r:
                    out[k] = json.loads(r.read())
                break
            except Exception as e:  # noqa: BLE001
                log(f"[台湾] {k} やり直し {i + 1}: {e}")
                time.sleep(10 * (i + 1))
        else:
            raise RuntimeError(f"{k} を取れない")
        time.sleep(1)
    return out


# ============================================================== 読み取り

def num(x) -> float | None:
    try:
        return float(str(x).replace(",", ""))
    except ValueError:
        return None


def pick(r: dict, *pats: str) -> float | None:
    """列名が業態と市場で少しずつ違うので、正規表現で順に探す。"""
    for p in pats:
        for k, v in r.items():
            if re.match(p, k) and num(v) is not None:
                return num(v)
    return None


def key(r: dict) -> str:
    return str(r.get("公司代號") or r.get("SecuritiesCompanyCode") or r.get("Code") or "").strip()


def text(x) -> str:
    return re.sub(r"[\s\u3000]+", " ", str(x or "")).strip(" *")


def income(form: str, r: dict) -> tuple:
    ni = pick(r, r"淨利（.*?）歸屬於母公司業主", r"本期(稅後)?淨利", r"繼續營業單位本期")
    pt = pick(r, r"(繼續營業單位)?稅前")
    if form in ("fh", "basi"):
        a, b = pick(r, "利息淨收益"), pick(r, "利息以外淨")
        rev = None if a is None or b is None else a + b
        # 金融持株会社の税引前利益は、列がずれて入っている会社がある
        if pt is not None and ni and ni > 0 and pt < ni * 0.8:
            pt = None
        return rev, pt, pt, ni
    rev = pick(r, "營業收入$", "收益$", "收入$")
    return rev, pick(r, r"營業利益") if form != "mim" else pt, pt, ni


def equity(r: dict) -> float | None:
    eq = pick(r, r"歸屬於母公司業主之?權益")
    if eq:
        return eq
    all_ = pick(r, r"權益總[計額]")
    return None if all_ is None else all_ - (pick(r, "非控制權益") or 0)


# ============================================================== 業種（台湾の産業分類 → 東証33業種）

IND = {"01": "3400", "02": "3050", "03": "3200", "04": "3100", "05": "3600", "06": "3500", "08": "3400", "09": "3150", "10": "3450", "11": "3350", "12": "3700", "14": "8050", "15": "5200", "16": "9050",
       "17": "7200", "18": "6100", "20": "3800", "21": "3200", "22": "3250", "23": "4050", "24": "3650", "25": "3650", "26": "3650", "27": "3650", "28": "3650", "29": "6050", "30": "5250", "31": "3650",
       "32": "5250", "33": "0050", "35": "9050", "36": "5250", "37": "3800", "38": "3800"}
FORM_SEC = {"basi": "7050", "fh": "7050", "bd": "7100", "ins": "7150"}
# 産業分類だけでは本業と合わない会社（手で確認）
OWN = {c: s for s, cs in {
    "2050": "2404 3703 5536 6139 6196 6691 9933", "3400": "2504 5520 5546 8463", "3700": "2208 2634 2645 6753", "3300": "6505",
    "5050": "2607 2608 2613 2633 2642 5601 5603 5604", "5100": "2603 2605 2606 2609 2612 2615 2617 2637 2641 5608", "5150": "2610 2618 2630 2646 6757",
    "5250": "2412 3045 4904 6184 9928", "6100": "1259 1268 2616 2723 2726 2727 2729 2732 2740 2751 2752 2753 2754 2755 3522 4419 7705 7708 7757 8927 8940 9937 2937 2947 2948 5903 5904 6968",
    "4050": "2072 3073 6869 6873 6994 7786 7842 8087 8440", "7200": "5871 6592 9941 6901", "9050": "5530 7855 9917 9925", "8050": "2514 9940 9945 9946", "7150": "5878 6028 2851"}.items() for c in cs.split()}
IND_BIZ = {"24": ["semis"], "28": ["semis"], "25": ["electronics"], "26": ["electronics"], "27": ["electronics"], "31": ["electronics"]}
# 日本で通っている呼び名。検索・質問・表示に使う
JA = dict(x.split("=") for x in """2330=TSMC 2317=ホンハイ・鴻海精密工業 2454=メディアテック・聯發科技 2303=UMC 2382=クアンタ 3231=ウィストロン 6669=ウィーウィン 4938=ペガトロン 2357=エイスース・ASUS 2356=インベンテック 2324=コンパル 3711=ASE
2308=デルタ電子 2376=ギガバイト 2603=エバーグリーン・エバーグリーンマリン 2618=エバー航空 2610=チャイナエアライン・中華航空 2609=陽明海運 2615=ワンハイラインズ・萬海航運 2353=エイサー 1216=ユニプレジデント・統一企業 2912=台湾セブンイレブン・統一超商
2408=南亜科技 1303=南亜プラスチック 1301=台湾プラスチック・台塑 6505=台塑石化 2002=中国鋼鉄 2881=富邦金控 2882=国泰金控 2891=中国信託・CTBC 2884=玉山金控・玉山銀行 2886=兆豊金控 2885=元大金控 2412=中華電信 3045=台湾大哥大 4904=遠伝電信
8299=ファイソン 2409=AUO・友達光電 3481=イノラックス・群創光電 2344=ウィンボンド 9904=宝成工業・ポウチェン 4958=ジェンディン 2377=MSI 2352=キスダ 2301=ライトン 3037=ユニマイクロン 1605=ワルシン 2327=ヤゲオ 2379=リアルテック 3034=ノバテック 2395=アドバンテック
2337=マクロニクス 6770=PSMC 5871=中租控股 9933=CTCI・中鼎工程 2105=正新ゴム・マキシス 9921=ジャイアント 9914=メリダ 2207=和泰汽車 2633=台湾高鉄・台湾新幹線 1101=台湾セメント 1102=アジアセメント 2646=スターラックス 6757=タイガーエア台湾 2727=王品 5903=台湾ファミリーマート
3008=ラーガン 2313=コンペック 3044=トライポッド 2347=聯強国際 5347=バンガード・世界先進 6488=グローバルウェーハズ 3702=WPG 3036=WTマイクロ 5880=合作金庫 2890=永豊金控 2883=凱基金控 2892=第一金控 2880=華南金控 1402=遠東新世紀 1210=大成長城 2208=台湾国際造船
2542=興富発建設 2501=国泰建設 2520=冠徳建設 2515=中華工程 5522=遠雄建設 2548=華固建設 2404=漢唐集成 6139=亜翔工程 2597=潤弘精密 5534=長虹建設 3703=欣陸 2535=達欣工程 5515=建国工程 2546=根基営造 9945=潤泰創新 9940=信義房屋""".split())


def sector(code: str, ind: str, full: str, form: str) -> str | None:
    if code in OWN:
        return OWN[code]
    if ind == "17":
        return FORM_SEC.get(form, "7200")
    if ind == "14" and re.search("工程|營造", full):
        return "2050"  # 「建設」を名乗る会社の多くは自社開発のマンション会社なので、不動産に入れる
    return IND.get(ind)


# ============================================================== 画面用

FIELDS = ["code", "name", "full", "en", "ja", "sec", "biz", "mk", "price", "cap", "per", "pbr", "yield", "rev", "op", "pt", "ni", "eq", "ta", "yoy", "ytd", "url", "since", "big"]


# 有報に英語の名前で載る台湾の会社（親会社や大株主）
EN_HOLDER = {"HON HAI PRECISION": "2317", "LITE-ON TECHNOLOGY": "2301", "ADVANTECH CO": "2395"}


def links(full: dict[str, str]) -> list:
    """日本の上場企業の有報（data/u/rel/）から、台湾の会社との持ち株。[持っている側の ID, 持たれている側の ID, 割合]"""
    def norm(s):
        return re.sub(r"股[份分]有限公司|\(股\)|[\s()]", "", unicodedata.normalize("NFKC", s).split("(常任")[0].replace("臺", "台").replace("台灣", "台湾"))
    by, out = {norm(n): c for c, n in full.items()}, {}
    for p in sorted((U / "rel").glob("JP_*.json")):
        d = F.read_json(p, {}) or {}
        for h in [*(d.get("shareholders") or []), *(d.get("affiliates") or [])]:
            name = h.get("name") or ""
            code = next((c for k, c in EN_HOLDER.items() if name.upper().startswith(k)), None) or (by.get(norm(name)) if re.search("公司|股", name) else None)
            r = h.get("ratio") or (h.get("vote") or 0) / 100
            if code and 0.01 <= r <= 1:
                pair = ("TW_" + code, p.stem) if "ratio" in h or h.get("kind") in ("parent", "other_related") else (p.stem, "TW_" + code)
                out[pair] = max(out.get(pair, 0), round(r, 4))
    return [[*k, v] for k, v in out.items()]


def build(raw: dict):
    today = raw["day"]
    info = {}
    for r in raw["info_l"]:
        info[key(r)] = (text(r["公司簡稱"]), text(r["公司名稱"]), text(r["英文簡稱"]), r["產業別"], "上市", num(r["已發行普通股數或TDR原股發行股數"]), text(r["網址"]), text(r["成立日期"])[:4])
    for r in raw["info_o"]:
        info[key(r)] = (text(r["CompanyAbbreviation"]), text(r["CompanyName"]), text(r["Symbol"]), r["SecuritiesIndustryCode"], "上櫃", num(r["IssueShares"]), text(r["WebAddress"]), text(r["DateOfIncorporation"])[:4])
    px = {key(r): (num(r.get("ClosingPrice", r.get("Close"))), r["Date"]) for k in ("px_l", "px_o") for r in raw[k]}
    per = {key(r): (num(r.get("PEratio", r.get("PriceEarningRatio"))), num(r.get("DividendYield", r.get("YieldRatio"))), num(r.get("PBratio", r.get("PriceBookRatio")))) for k in ("per_l", "per_o") for r in raw[k]}
    mon = {key(r): (num(r["累計營業收入-當月累計營收"]), num(r["累計營業收入-去年累計營收"]), r["資料年月"]) for k in ("rev_l", "rev_o") for r in raw[k]}
    big = defaultdict(list)
    for r in raw["big_l"] + raw["big_o"]:
        if text(r["大股東名稱"]) not in big[key(r)]:
            big[key(r)].append(text(r["大股東名稱"]))
    form, inc, bal, quarters = {}, {}, {}, Counter()
    for m in "lo":
        for f in FORMS:
            for n, box in (("is", inc), ("bs", bal)):
                for r in raw[f"{n}_{m}_{f}"]:
                    c, y, q = key(r), num(r.get("年度") or r.get("Year")), num(r.get("季別") or r.get("Season"))
                    if c and y and q:
                        box[c] = (f"{int(y) + 1911}Q{int(q)}", r)
                        form[c] = f
                        quarters[box[c][0]] += 1
    Q = quarters.most_common(1)[0][0]
    y, q = int(Q[:4]), int(Q[-1])
    hist = F.read_json(U / "tw_hist.json", {}) or {}
    mil = lambda x: None if x is None else round(x / 1e3, 1)  # 千台湾ドル → 百万台湾ドル  # noqa: E731
    now = hist.setdefault(Q, {})
    rows, why, off, ttm_n = [], Counter(), [], 0
    for c, (name, full, en, ind, mk, shares, url, since) in info.items():
        if ind == "91":
            why["預託証券（本社が海外で、別の市場に本体が上場）"] += 1
            continue
        if c not in inc or c not in bal or inc[c][0] != Q or bal[c][0] != Q:
            why["いちばん新しい四半期の決算がまだ無い"] += 1
            continue
        cur = [mil(x) for x in income(form[c], inc[c][1])]
        eq, ta = mil(equity(bal[c][1])), mil(pick(bal[c][1], r"資產總[計額]"))
        if cur[3] is None or eq is None:
            why["純利益か純資産を読めない"] += 1
            continue
        now[c] = [*cur, eq]
        # 直近12か月 = 前の通期 ＋ 今年の累計 − 前年の同じ時期。前の年の分がまだ無いうちは、累計を1年分に引き伸ばす
        full_y, same = hist.get(f"{y - 1}Q4", {}).get(c), hist.get(f"{y - 1}Q{q}", {}).get(c)
        if q < 4 and full_y and same:
            ttm_n += 1
            year = [None if None in t else round(t[0] + t[1] - t[2], 1) for t in zip(cur, full_y, same)]
        else:
            year = [None if x is None else round(x * 4 / q, 1) for x in cur]
        price = px.get(c, (None,))[0]
        cap = round(price * shares / 1e6, 1) if price and shares else None
        pe, yl, pb = per.get(c, (None,) * 3)
        # 時価総額 ÷ 純資産 が取引所の PBR と大きく違うのは、株式数か純資産の取り違え
        if cap and pb and eq > 0 and not 0.7 < cap / eq / pb < 1.4:
            off.append((c, name, round(cap / eq, 2), pb))
            cap = None
        # 取引所の PER は直近4四半期の1株利益で計算されている。黒字の会社は、そこから直近12か月の純利益を戻せる
        if cap and pe and year[3] and cap / pe > 0:
            year[3] = round(cap / pe, 1)
        a, b, ym = mon.get(c, (None, None, None))
        s = sector(c, ind, full, form[c])
        rows.append([c, name, full, en or None, JA[c].split("・") if c in JA else None, s, IND_BIZ.get(ind) if s == "3650" and ind in IND_BIZ else [O.SECTOR_BIZ[s]] if s in O.SECTOR_BIZ else [], mk, price, cap, pe or None, round(cap / eq, 2) if cap and eq > 0 else None, yl,
                     *year, eq, ta, round(a / b - 1, 4) if a and b and b > 0 else None, cur, url or None, since or None, big.get(c) or None])
    log(f"[台湾] 名簿 {len(info)} 社 → 画面 {len(rows)} 社（{Q}）。外した理由: {dict(why)}。直近12か月で計算 {ttm_n} 社")
    log(f"[台湾] 時価総額あり {sum(r[9] is not None for r in rows)}、取引所の PBR と合わず時価総額を外した {len(off)}: {off[:12]}")
    if len(rows) < MIN_ROWS:
        raise RuntimeError("会社が少なすぎるので、前のデータを残す")
    rows.sort(key=lambda r: -(r[9] or 0))
    day = Counter(v[1] for v in px.values()).most_common(1)[0][0]
    ym = Counter(v[2] for v in mon.values()).most_common(1)[0][0]
    F.write_json(U / "tw_hist.json", hist, compact=True)
    F.write_json(U / "tw.json", {"updated": today, "quarter": Q, "price_date": f"{int(day[:3]) + 1911}-{day[3:5]}-{day[5:]}", "month": f"{int(ym[:3]) + 1911}-{ym[3:]}", "basis": "ttm" if ttm_n > len(rows) / 2 or q == 4 else "annualized",
                                  "src": "臺灣證券交易所 OpenAPI・證券櫃檯買賣中心 OpenAPI", "links": (own := links({r[0]: r[2] for r in rows})), "fields": FIELDS, "companies": rows}, compact=True)
    log(f"[台湾] 日本の上場企業との持ち株: {own}")
    log(f"[台湾] 業種: {dict(Counter(r[5] for r in rows).most_common())}")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", help="ダウンロードしたものを残すファイル（.json.xz）")
    a = ap.parse_args(argv)
    p = Path(a.raw) if a.raw else None
    if p and p.exists():
        raw = json.load(lzma.open(p, "rt"))
    else:
        raw = fetch_raw()
        if p:
            with lzma.open(p, "wt") as f:
                json.dump(raw, f, ensure_ascii=False)
    raw.setdefault("day", dt.date.today().isoformat())
    build(raw)


if __name__ == "__main__":
    main()
