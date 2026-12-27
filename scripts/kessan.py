#!/usr/bin/env python3
"""官報の決算公告（gBizINFO の「決算情報」）から、日本の非上場企業を集める。

    python scripts/kessan.py                  # ダウンロード → 画面用ファイル（要 GBIZ_TOKEN）
    python scripts/kessan.py --raw DIR        # ダウンロードしたものを DIR に残す。DIR に残っていれば通信しない

毎回まるごと取り直して作り直す（合わせて 340MB ほど、数分）。状態のファイルは持たない。
  data/u/kessan.json        一覧（1社1行）。検索・M&A・質問欄で使う
  data/u/kk/<下2けた>.json  会社ページ用の年ごとの数字（法人番号の下2けたで100個に分ける）
ID は JP_C＋法人番号13けた。多くの会社の公告は貸借対照表と当期純利益だけで、売上が載るのは大会社（資本金5億円以上か負債200億円以上）が中心。
業種は決算公告に無いので、上場企業の有報の子会社一覧・法人の届け出・会社名から見分ける。見分けられない会社は値段を見積もらない。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import http.cookiejar
import io
import json
import lzma
import os
import re
import shutil
import sys
import tempfile
import unicodedata
import urllib.parse
import urllib.request
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch as F  # noqa: E402
import onto as O  # noqa: E402
import relations as R  # noqa: E402
import universe as V  # noqa: E402
import unlisted as N  # noqa: E402

U = F.DATA / "u"
log = F.log
TOP = "https://info.gbiz.go.jp/hojin/DownloadTop"
OLD_DAYS = 913   # 最新の決算が2年半以上前の会社は出さない（unlisted.py と同じ）
MIN_SIZE = 5e8   # 売上（無ければ総資産）が5億円に満たない会社は出さない
MIN_ROWS = 5000  # これより少なければ、取り損ねとみて前のデータを残す
UNITS = {"円": 1, "千円": 1e3, "万円": 1e4, "百万円": 1e6, "億円": 1e8}
nfk = lambda s: unicodedata.normalize("NFKC", s or "")  # noqa: E731


# ============================================================== 取得

def download(kind: str, path: Path):
    """一括ダウンロードの画面と同じ手順（画面を開いてから、アクセストークンを付けて送る）。トークンはログに出さない。"""
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    head = {"User-Agent": "Mozilla/5.0"}
    html = op.open(urllib.request.Request(TOP, headers=head), timeout=120).read().decode("utf-8")
    action = re.search(r'action="([^"]*/Download[^"]*)"', html).group(1)
    form = {"downfile": kind, "meta": "", "downenc": "UTF-8", "apiToken": os.environ["GBIZ_TOKEN"].strip(), "isZip": "on", "downtype": "zip"}
    with op.open(urllib.request.Request(urllib.parse.urljoin(TOP, action), urllib.parse.urlencode(form).encode(), head), timeout=900) as r, open(path, "wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)
    if not zipfile.is_zipfile(path):
        raise RuntimeError(f"gBizINFO の {kind} が ZIP で返らなかった（トークンの期限切れか、画面の変更）")
    log(f"[決算公告] {kind} {path.stat().st_size / 1e6:.0f}MB")


TAG = re.compile(r'<ReportName 表名="([^"]*)"|<BsPlDate 日付="([^"]*)"|<Subject>([^<]*)</Subject>\s*<Amount>([^<]*)</Amount>')


def fetch_raw(raw: Path):
    """公告 → notices.jsonl.xz、公告を出した会社の基本情報 → basic.jsonl.xz、有報を出す会社の法人番号 → edinet.json"""
    corps = set()
    download("Kessanjoho", raw / "k.zip")
    with zipfile.ZipFile(raw / "k.zip") as z, lzma.open(raw / "notices.jsonl.xz", "wt", encoding="utf-8") as out:
        for info in z.infolist():
            t = z.read(info).decode("utf-8-sig", "replace")
            one = lambda k: (re.search(rf"<{k}>([^<]*)</{k}>", t) or ("", ""))[1]  # noqa: B023, E731
            rows = [["R", m[1]] if m[1] is not None else ["D", m[2]] if m[2] is not None else [m[3], m[4]] for m in TAG.finditer(t)]
            corps.add(one("CorporateNumber"))
            out.write(json.dumps([one("CorporateNumber"), one("CompanyName"), one("Unit"), one("Period"), one("IssueDate"), rows], ensure_ascii=False) + "\n")
    download("Kihonjoho", raw / "b.zip")
    want = {"閉鎖": "状態", "place": "登記住所", "emp": "従業員数", "about": "事業概要", "url": "WebサイトURL", "kind": "事業種目", "since": "設立年月日"}
    csv.field_size_limit(10**9)
    with zipfile.ZipFile(raw / "b.zip") as z, lzma.open(raw / "basic.jsonl.xz", "wt", encoding="utf-8") as out:
        for r in csv.DictReader(io.TextIOWrapper(z.open(z.infolist()[0]), "utf-8-sig")):
            if r["法人番号"] in corps:
                out.write(json.dumps({"corp": r["法人番号"], **{k: r[v] for k, v in want.items() if r[v]}}, ensure_ascii=False) + "\n")
    with zipfile.ZipFile(io.BytesIO(F.http_get(V.EDINET_CODELIST, {"User-Agent": "Mozilla/5.0"}))) as z:
        lines = z.read(z.namelist()[0]).decode("cp932").splitlines()[1:]
    ed = {}
    for r in csv.DictReader(lines):
        code = next((v for k, v in r.items() if k and "コード" in k and re.fullmatch(r"E\d{5}", v or "")), None)
        if r.get("提出者法人番号") and code:
            ed[r["提出者法人番号"].strip()] = [code, 1 if r.get("上場区分") == "上場" else 0]
    F.write_json(raw / "edinet.json", ed)
    for f in ("k.zip", "b.zip"):
        (raw / f).unlink()


# ============================================================== 公告を読む

ERA = {"令和": 2018, "平成": 1988}
SALES = ["売上高", "営業収益", "売上収益", "完成工事高", "営業収入", "営業総収益", "総売上高", "事業収益", "事業収入", "海運業収益", "鉄道事業営業収益", "純営業収益", "経常収益", "経常収益計"]


def date_of(s: str) -> str | None:
    m = re.findall(r"(令和|平成)?(\d+|元)年(\d+)月(\d+)日", nfk(s))
    if not m:
        return None
    era, y, mo, d = m[-1]  # 期間なら終わりの日
    y = (1 if y == "元" else int(y)) + ERA.get(era, 0)
    try:
        return dt.date(y, int(mo), int(d)).isoformat() if 2015 < y < 2100 else None
    except ValueError:
        return None


def parse(rows: list, unit: float) -> tuple[str | None, dict]:
    """1件の公告 → (決算日, 数字)。連結と単体が両方あれば連結、同じ表が2つあれば先のものを使う。"""
    sheets, cur = [], None
    for a, b in rows:
        if a == "R":
            cur = {"name": b, "end": None, "v": []}
            sheets.append(cur)
        elif cur is None:
            continue
        elif a == "D":
            if cur["end"]:  # 同じ名前の表がもう1期分
                cur = {"name": cur["name"], "end": None, "v": []}
                sheets.append(cur)
            cur["end"] = date_of(b)
        elif re.fullmatch(r"-?\d+", b):
            cur["v"].append((re.sub(r"[\s（）()「」]|^うち|^内", "", nfk(a)).removeprefix("うち").removeprefix("内"), int(b) * unit))
    pick = lambda w: sorted((s for s in sheets if w in s["name"]), key=lambda s: "連結" not in s["name"])[:1]  # noqa: E731
    bs, pl = pick("貸借対照表") or pick("財政状態"), pick("損益計算書")
    if not bs or not bs[0]["end"]:
        return None, {}
    B, P = bs[0]["v"], (pl[0]["v"] if pl and pl[0]["end"] == bs[0]["end"] else [])
    get = lambda v, *ks: next((x for k in ks for n, x in v if n == k), None)  # noqa: E731

    def profit(v, *ks):  # 損失は正の数で載るので、マイナスに直す
        x = get(v, *ks)
        loss = get(v, *[k.replace("利益", "損失") for k in ks])
        return x if x is not None else -abs(loss) if loss is not None else None

    out = {}
    tot = [x for n, x in B if re.fullmatch(r"(資産|負債・?純資産|負債及び純資産|負債純資産)?(の部)?(合計|計)", n)]
    ca, fa, cl, fl = (get(B, k) or 0 for k in ("流動資産", "固定資産", "流動負債", "固定負債"))
    out["total_assets"] = max(tot) if tot else ca + fa or None
    eq = get(B, "純資産合計", "純資産の部合計")
    if eq is None:
        cap = get(B, "株主資本", "社員資本", "資本合計")
        if cap is not None:
            eq = cap + sum(get(B, k) or 0 for k in ("評価・換算差額等", "新株予約権", "非支配株主持分", "少数株主持分"))
    ta = out["total_assets"]
    if ta and eq is not None:  # 資産 − 負債 と大きくずれるときは、載っている数字のどちらかが読み違い
        debt = cl + fl + sum(x for n, x in B if n == "特別法上の準備金" or n == "引当金")
        if eq > ta * 1.01 or (cl and abs(ta - debt - eq) > 0.05 * ta and get(B, "負債合計", "負債の部合計") != ta - eq):
            return bs[0]["end"], {}
        out["equity"] = eq
    out["net_income"] = profit(P, "当期純利益", "当期利益", "親会社株主に帰属する当期純利益") if P else None
    if out["net_income"] is None:
        out["net_income"] = profit(B, "当期純利益", "当期利益")
    out["revenue"] = get(P, *SALES)
    out["operating_income"], out["ordinary_income"], out["pretax_income"] = profit(P, "営業利益"), profit(P, "経常利益"), profit(P, "税引前当期純利益", "税金等調整前当期純利益", "税引前当期利益")
    out["capital"] = get(B, "資本金")
    if out["revenue"] is not None and out["revenue"] <= 0:
        out["revenue"] = None
    return bs[0]["end"], {k: v for k, v in out.items() if v is not None}


def read_notices(path: Path) -> dict[str, dict]:
    """法人番号 → {name, rows: {決算日: 数字}}。同じ決算日が2つあれば、あとに出た公告（訂正）を使う。"""
    cos: dict[str, dict] = {}
    for line in lzma.open(path, "rt", encoding="utf-8"):
        corp, name, unit, period, issued, rows = json.loads(line)
        mul = UNITS.get(nfk(unit).replace("単位", "").strip(": "))
        if not re.fullmatch(r"\d{13}", corp) or not mul or "最終" in period:
            continue
        end, v = parse(rows, mul)
        day = date_of(issued.replace("/", "年", 1).replace("/", "月", 1) + ("日" if "/" in issued else ""))
        if not end or not v.get("total_assets") or v["total_assets"] <= 0:
            continue
        # 単位の書き違い。売上を載せていない会社で資産1兆円、資産の5倍を超える損益はありえないとみる
        if "revenue" not in v and v["total_assets"] > 1e12:
            continue
        if abs(v.get("net_income") or 0) > 5 * v["total_assets"]:
            del v["net_income"]
        c = cos.setdefault(corp, {"name": "", "day": "", "rows": {}})
        if day and day >= c["day"]:
            c["name"], c["day"] = name, day
        old = c["rows"].get(end)
        if not old or (day or "") >= old["day"]:
            c["rows"][end] = {**v, "day": day or ""}
    for c in cos.values():
        # 単位の取り違え（千円を百万円と書いた公告など）は、前後の年と比べて100倍以上ずれるので外す
        ends = sorted(c["rows"])
        med = sorted(c["rows"][e]["total_assets"] for e in ends)[len(ends) // 2]
        for e in ends:
            if len(ends) >= 3 and not 0.01 < c["rows"][e]["total_assets"] / med < 100:
                del c["rows"][e]
    return cos


# ============================================================== 業種と親会社

# 言葉 → 東証33業種。上から順に見る（会社名は後ろのほうの言葉が本業を表すことが多いが、迷う言葉は下に置く）
WORDS = [(s, re.compile(p)) for s, p in [
    ("7150", r"生命保険|損害保険|少額短期|再保険|海上火災"), ("7100", r"証券|先物|アセットマネジメント|投信|投資顧問"), ("7050", r"銀行"),
    ("7200", r"リース(?!キン)|クレジット|信用保証|債権回収|ファイナンス|カード(?!ボード)|ファクタリング|貸金|信販|保険代理|保険サービス|インシュアランス|キャピタル|保証サービス"),
    ("5150", r"航空(?!機|宇宙|電子)|エアライン|エアポート"), ("5100", r"海運|汽船|フェリー|船舶(?!用)|シッピング|マリン(?!フード)|商船"),
    ("5200", r"倉庫|港運|埠頭|ふ頭|ターミナル|通関|フォワーディング|梱包"),
    ("5050", r"運輸|運送|物流|陸運|鉄道|電鉄|バス(?!ケ|ル|ト)|タクシー|交通|輸送(?!用|機)|ロジスティ|ロジテ|急便|配送|トランスポート|通運|ハイヤー|宅配"),
    ("3250", r"製薬|薬品工業|医薬品.{0,6}(製造|開発)|ファーマ(?!シー)|創薬|バイオ医薬"),
    ("6100", r"薬局|ドラッグ|ファーマシー|百貨店|スーパー|ストア|小売|家電量販|書店|自動車販売|日産自動車販売|トヨペット|トヨタカローラ|トヨタモビリティ|ネッツトヨタ|ホンダカーズ|オート販売|中古車|レストラン|外食|飲食|フードサービス|居酒屋|コンビニ|通信販売|ホームセンター|生活協同|石油販売|カフェ|ディーラー|店舗.{0,6}(運営|経営)|眼鏡|呉服"),
    ("6050", r"商事|商会|卸|トレーディング|通商|貿易|商社|物産|セールス|マーケティング&?セールス|輸入販売|販売(?!促進)|薬品$|産商|鋼商|興商|商店|輸出入"),
    ("2050", r"建設|工務店|土木|舗装|設備工業|電設|ハウス(?!テンボス|食品|ウェア|キーピング)|ホーム(?!ページ|センター|ズ$|サービス)|住宅(?!ローン|設備機器)|工事|塗装|造園|内装|管工|鉄建|建築(?!資材|金物)|道路(?!公社|サービス)|さく井|基礎工|空調|防水|電気工業|緑化|エンジニアリング$"),
    ("8050", r"不動産|地所|都市開発|ビルディング|ビル(?!ダ|メン|管理|サ|ド)|リアルエステート|リアルティ|プロパティ|エステート|駐車場|パーキング|マンション|賃貸|興産|土地|開発ビル|市街地"),
    ("4050", r"電力|ガス(?!ケット|トロ|ト)|発電|エナジー|ソーラー|太陽光|風力|バイオマス|熱供給|パワー(?!ト)|地熱|水力|エネルギー"),
    ("5250", r"システム(?!キッチン)|ソフト(?!ドリンク|クリーム)|情報|通信|テレビ|放送|新聞|出版|メディア|データ|デジタル|ネットワーク|コンピュ|IT|アプリ|ゲーム|クラウド|テレコム|映画|映像|ケーブル|ソリューション|テック|書籍|ウェブ|インターネット|音楽|レコード|\bAI\b|ＡＩ|ラジオ|エフエム|アニメ"),
    ("3700", r"自動車(?!整備|学校|教習|用品|販売)|車体|造船|車両|オート(?!メ|ス|リ)|モーター(?!ス)|航空機|航空宇宙|ドック"),
    ("3750", r"精密|計測|計器|光学|時計|医療機器|メディカル機器|カメラ|試験機"),
    ("3650", r"電機|電器|電子|エレクトロ|半導体|電装|電池|デバイス|照明|電気(?!工事|ビジ)|無線|センサ|セミコンダクタ"),
    ("3050", r"食品|製粉|製菓|乳業|酒造|飲料|ビール|製糖|製麺|醸造|フーズ|フード|ハム|ミート|水産加工|冷凍|食肉|製パン|ベーカリー|コーヒー|給食|惣菜|菓子|製茶|酪農|豆腐|味噌|醤油|コカ・?コーラ|ボトリング|牛乳|デリカ|食糧|精米"),
    ("3100", r"繊維|紡績|織物|アパレル|縫製|染色|ニット|衣料|ユニフォーム|ファッション|レーヨン"),
    ("3150", r"製紙|紙業|紙工|段ボール|パルプ|紙器|パッケージ|包装|コンテナー"),
    ("3300", r"石油|オイル|アスファルト|アスコン|コークス"), ("3350", r"ゴム|タイヤ"),
    ("3200", r"化学|化成|ケミカル|樹脂|プラスチック|塗料|インキ|化粧品|コスメ|油脂|肥料|農薬|接着|石鹸|洗剤|化工|ポリ|フィルム|香料|色素"),
    ("3400", r"硝子|ガラス|セメント|コンクリ|生コン|陶器|窯業|耐火|砕石|石材|セラミック|炭素|カーボン"),
    ("3500", r"アルミ|伸銅|電線|非鉄|マグネシウム|チタン|貴金属|銅管|合金|製錬"), ("3450", r"製鉄|製鋼|鋼管|鉄鋼|特殊鋼|鋳鉄|鋼業|鋼板|スチール|鍛造|鋳造|鍛工|鋳鋼|鋼材"),
    ("3550", r"金属|製缶|金物|ねじ|ボルト|ばね|鉄工|サッシ|バルブ|鉄構|橋梁|金型|鈑金|シャッター|めっき|メッキ|熱処理|発條|スプリング"),
    ("3600", r"機械|機工|重工|マシン|機器|農機|工機|油圧|ポンプ|製作所|エレベータ|ロボット|精機|工具|ベアリング|建機|プラント|装置"),
    ("1050", r"鉱業|鉱山|石灰|採石|石炭|資源開発|ガス田|油田|ドリリング"), ("0050", r"農業|農園|農場|ファーム(?!ウェア)|漁業|水産|養殖|林業|牧場|畜産|種苗|養豚|養鶏|アグリ|林産"),
    ("3800", r"印刷|家具|玩具|楽器|文具|スポーツ用品|木材|製材|合板|建材|雑貨"),
    ("9050", r"ホテル|旅館|リゾート|病院|介護|福祉|ケア|人材|スタッフ|派遣|警備|ビル管理|ビルメン|ビルサービス|清掃|クリーン|メンテナンス|サービス|コンサル|広告|エージェンシー|旅行|観光|ツーリスト|教育|学院|学園|スクール|塾|ゴルフ|カントリー|スポーツ|フィットネス|レジャー|アミューズメント|遊園|パチンコ|ブライダル|冠婚|葬|互助会|環境|リサイクル|廃棄物|産廃|検査|分析|研究所|レンタル|デザイン|会館|劇場|興行|アウトソーシング|キャリア|リサーチ|調査|測量|設計|特許|技術(?!者)|健康|温泉|競馬|ボウリング|整備|車検|サポート|代行|ヘルスケア|PFI|ＰＦＩ"),
]]
KIND = {"A": "0050", "B": "0050", "C": "1050", "D": "2050", "F": "4050", "G": "5250", "H": "5050", "J": "7200", "L": "9050", "M": "9050", "N": "9050", "O": "9050", "P": "9050"}  # 日本標準産業分類の大分類（製造・卸小売は中身が分かれすぎるので使わない）


def sector_of(name: str, about: str, kind: str, biz: list[str]) -> str | None:
    n = re.sub(r"\(.*?\)|株式会社|有限会社|合同会社", "", nfk(name))
    big = KIND.get(kind[:1])
    own = [s for s, p in WORDS if p.search(n)]
    # 有報の子会社一覧にある事業の説明 → 届け出の事業概要。会社名の言葉と同じ業種が含まれていれば、それを優先
    for t in [*biz, nfk(about).split("\n")[0][:60]]:
        t = nfk(t)
        hit = [s for s, p in WORDS if p.search(t)]
        if "製造" in t or "メーカー" in t:
            hit = [s for s in hit if "3000" < s < "4000"] or hit
        if hit:
            return next((s for s in own if s in hit), own[0] if own and own[0] not in ("9050", "5250", "3600") else hit[0])
    if big and big in own:
        return big
    if kind[:1] == "E":
        own = [s for s in own if "3000" < s < "4000"]
    if kind[:1] == "I":
        return next((s for s in own if s in ("6100", "6050")), "6050")
    return big or (own[0] if own else None)


def affiliates(names: dict[str, str]) -> dict[str, list]:
    """会社名 → [(親の ID, 親の名前, 議決権, 事業の説明, 子会社か)]。有報の「関係会社の状況」から。"""
    out = defaultdict(list)
    for cid, name in names.items():
        for a in (F.read_json(U / "rel" / f"{cid}.json", {}) or {}).get("affiliates") or []:
            if a["kind"] in ("subsidiary", "associate"):
                b = "" if re.fullmatch(r"[\d,.\s%-]*|.*(百万円|千円|資金|役員|同上).*", nfk(a.get("business"))) else a["business"]
                out[R.norm_name(a["name"])].append((cid, name, a.get("vote"), b, a["kind"] == "subsidiary"))
    return out


# ============================================================== 画面用

FIELDS = ["id", "name", "sec", "end", "ta", "eq", "ni", "rev", "op", "pt", "revp", "nip", "cagr", "parent", "owners", "place", "emp", "golf"]


def build(raw: Path):
    cos = read_notices(raw / "notices.jsonl.xz")
    basic = {b["corp"]: b for b in map(json.loads, lzma.open(raw / "basic.jsonl.xz", "rt", encoding="utf-8"))}
    ed = F.read_json(raw / "edinet.json", {})
    unl = F.read_json(U / "unlisted.json", {"companies": []})["companies"]
    listed = {c["id"]: c["name"] for c in F.read_json(U / "companies.json", {"companies": []})["companies"] if c["market"] == "jp"}
    shown = {c["id"][3:] for c in unl}  # 有報のある会社は、そちらのページに任せる
    names = {**listed, **{c["id"]: c["name"] for c in unl}}
    taken, aff = {R.norm_name(n) for n in names.values()}, affiliates(names)
    dup = Counter(R.norm_name(c["name"]) for c in cos.values())
    old, rows, chunks, why = (dt.date.today() - dt.timedelta(days=OLD_DAYS)).isoformat(), [], defaultdict(dict), Counter()
    for corp, c in cos.items():
        b, ends, key = basic.get(corp, {}), sorted(c["rows"]), R.norm_name(c["name"])
        e = ed.get(corp)
        if not re.search(r"株式会社|有限会社|合同会社|合資会社|合名会社", c["name"]):
            why["会社でない（財団・特定目的会社など）"] += 1
            continue
        if b.get("閉鎖") == "閉鎖":
            why["登記が閉鎖"] += 1
            continue
        # 上場企業・有報のある会社と同じ会社。法人番号で見分け、名簿に法人番号が無いときだけ名前で見る
        if (e and (e[1] or e[0] in shown)) or (key in taken and not (ed and dup[key] > 1)):
            why["上場企業・有報のある会社"] += 1
            continue
        if not ends or ends[-1] < old:
            why["決算が古い"] += 1
            continue
        r = c["rows"][ends[-1]]
        if r.get("revenue", r["total_assets"]) < MIN_SIZE:
            why["売上（無ければ総資産）が5億円未満"] += 1
            continue
        if "equity" not in r:
            why["純資産を読めない"] += 1
            continue
        hit = [] if dup[key] > 1 or len(key) < 3 else sorted(aff.get(key, []), key=lambda x: (-(x[2] or 0), -x[4]))
        sec = sector_of(c["name"], b.get("about", ""), b.get("kind", ""), [x[3] for x in hit if x[3]])
        par = next((x for x in hit if x[4] and (x[2] is None or x[2] > 50)), None)
        own = {}
        for cid, _, vote, _, _ in hit:
            if vote and 0 < vote <= 100:
                own[cid] = max(own.get(cid, 0), round(vote / 100, 4))
        prev = c["rows"].get(ends[-2]) if len(ends) > 1 else None
        near = prev and 330 < (dt.date.fromisoformat(ends[-1]) - dt.date.fromisoformat(ends[-2])).days < 400
        first = next((x for x in ends if x[:4] == str(int(ends[-1][:4]) - 3) and x[5:7] == ends[-1][5:7]), None)
        cagr = (r["revenue"] / c["rows"][first]["revenue"]) ** (1 / 3) - 1 if first and r.get("revenue") and c["rows"][first].get("revenue") else None
        name = re.sub(r"[（(].*?旧.*?[）)]", "", c["name"]).replace("　", " ").strip()
        short = re.sub(r"株式会社|有限会社|合同会社", "", name).strip()
        mil = lambda x: None if x is None else round(x / 1e6, 1) if abs(x) < 1e8 else round(x / 1e6)  # noqa: E731
        rows.append([corp, short, sec, ends[-1], mil(r["total_assets"]), mil(r["equity"]), mil(r.get("net_income")), mil(r.get("revenue")),
                     mil(r.get("operating_income")), mil(r.get("pretax_income")), mil(prev.get("revenue")) if near else None, mil(prev.get("net_income")) if near else None,
                     round(cagr, 4) if cagr is not None else None, (par[1][:40] if par else None), [list(x) for x in own.items()] or None,
                     re.sub(r"^(.{2,3}?[都道府県])(.*?[市区町村]).*", r"\1\2", b.get("place", ""))[:14] or None, int(b["emp"]) if b.get("emp", "").isdigit() else None,
                     1 if N.GOLF.search(nfk(name + b.get("about", ""))) else None])
        chunks[corp[-2:]][corp] = {"full": name, "place": b.get("place"), "about": nfk(b.get("about", ""))[:300] or None, "url": b.get("url"), "since": b.get("since"),
                                   "parent": par[1] if par else None, "parent_id": par[0] if par else None, "parent_vote": par[2] if par else None, "day": r["day"],
                                   "annual": [{"end": x, **{k: v for k, v in c["rows"][x].items() if k != "day"}} for x in ends]}
    log(f"[決算公告] 公告のある会社 {len(cos)} 社 → 画面 {len(rows)} 社。外した理由: {dict(why)}")
    if len(rows) < MIN_ROWS:
        raise RuntimeError("会社が少なすぎるので、前のデータを残す")
    rows.sort(key=lambda r: -(r[7] or r[4]))
    pbr = N.sector_pbr()
    F.write_json(U / "kessan.json", {"updated": dt.date.today().isoformat(), "pbr": pbr, "biz": O.SECTOR_BIZ, "fields": FIELDS, "companies": rows}, compact=True)
    shutil.rmtree(U / "kk", ignore_errors=True)
    for k, v in chunks.items():
        F.write_json(U / "kk" / f"{k}.json", V._round({a: {x: y for x, y in b.items() if y not in (None, "")} for a, b in sorted(v.items())}), compact=True)
    size = [r[7] for r in rows if r[7]]
    log(f"[決算公告] 業種あり {sum(bool(r[2]) for r in rows)}、親会社あり {sum(bool(r[13]) for r in rows)}、売上あり {len(size)}（10〜20億円 {sum(1000 <= x <= 2000 for x in size)}）、"
        f"値段の見積もりあり {sum(1 for r in rows if r[2] in pbr and r[5] > 0 and r[6] is not None)}")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", help="ダウンロードしたものを残す場所")
    a = ap.parse_args(argv)
    with tempfile.TemporaryDirectory() as tmp:
        raw = Path(a.raw or tmp)
        raw.mkdir(parents=True, exist_ok=True)
        if not (raw / "notices.jsonl.xz").exists():
            fetch_raw(raw)
        build(raw)


if __name__ == "__main__":
    main()
