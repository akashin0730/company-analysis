"""企業データのオントロジー（第1段階）を組み立てる。

今あるデータ（data/u, data/insight, data/watchlist.json）だけから、
「もの」（会社・業種・事業の種類・取り組みテーマ・指標・決算期・書類）と、それらをつなぐ「関係」を書き出す。
新しいデータ取得はしない。外部への通信もしない。

出力（data/onto/）:
  schema.json        辞書: もの・関係・指標・業種の細分類・事業の種類・テーマの定義
  index.json         全業種（日米の上場企業）の会社ごとのつながりの要約（画面の「つながり」と質問欄が読む）
  co/<id>.json       会社ごとのつながりの詳細（根拠の文・事業セグメント・似ている会社。会社ページが読む）
  graph/<業種>.jsonld 同じ内容を JSON-LD（知識グラフの標準形式）で、東証33業種ごとに
  themes.json        テーマ・事業の種類・業種 → 会社の逆引き

使い方: python scripts/onto.py
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from relations import norm_name  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "onto"
BASE = "https://akashin0730.github.io/company-analysis/onto#"

# 通貨をまたぐ規模の比較に使う円の目安（data/fx.json、画面と同じ表）
FX = json.loads((DATA / "fx.json").read_text(encoding="utf-8"))["jpy"]

# ---------------------------------------------------------------- 辞書
CLASSES = {
    "Company": ("会社", "上場している会社。日本は証券コード、米国はティッカーで識別する。"),
    "Industry": ("業種", "東証33業種と、その下の細分類（建設業ではゼネコン・ハウスメーカーなど）。"),
    "BusinessType": ("事業の種類", "会社をまたいで比べるための共通の言葉（建築・土木・住宅など）。"),
    "Segment": ("事業セグメント", "会社が開示している事業の区分。売上・利益を持つ。"),
    "Theme": ("取り組みテーマ", "DX・脱炭素など、会社が開示の中で触れている取り組み。"),
    "Metric": ("指標", "売上高・ROE・平均年収など。定義・単位・分類を持つ。"),
    "FiscalPeriod": ("決算期", "通期・半期・四半期。終了日で識別する。"),
    "Document": ("書類", "有価証券報告書・10-K など、数字や文章の出典。"),
    "Observation": ("観測値", "ある会社・ある決算期・ある指標の値と、その出典。"),
    "Shareholding": ("持ち株", "大株主がある会社の株を何%持っているか（有報の『大株主の状況』）。"),
}
RELATIONS = {
    "inIndustry": ("属する", "Company", "Industry"),
    "broader": ("の一部", "Industry", "Industry"),
    "hasBusiness": ("営む", "Company", "BusinessType"),
    "mainBusiness": ("主力は", "Company", "BusinessType"),
    "hasSegment": ("持つ", "Company", "Segment"),
    "segmentType": ("種類は", "Segment", "BusinessType"),
    "pursues": ("取り組む", "Company", "Theme"),
    "similarTo": ("似ている", "Company", "Company"),
    "observedFor": ("の値", "Observation", "Company"),
    "metric": ("指標は", "Observation", "Metric"),
    "period": ("決算期は", "Observation", "FiscalPeriod"),
    "source": ("出典は", "Observation", "Document"),
    "parentCompany": ("親会社は", "Company", "Company"),
    "subsidiary": ("子会社は", "Company", "Company"),
    "associate": ("関連会社は", "Company", "Company"),
    "holder": ("株主は", "Shareholding", "Company"),
    "issuer": ("株を出した会社は", "Shareholding", "Company"),
}

# 指標: key, 名前, 単位, 分類, 説明
METRICS = [
    ("revenue", "売上高", "通貨", "規模", "日本の銀行は経常収益"),
    ("operating_income", "営業利益", "通貨", "稼ぐ力", "米国の住宅会社は出していないことが多い"),
    ("net_income", "純利益", "通貨", "稼ぐ力", "親会社株主に帰属する当期純利益"),
    ("rev_growth", "売上の伸び（前期比）", "比率", "成長", ""),
    ("rev_cagr3", "売上の伸び（3年平均）", "比率", "成長", "3年前からの年平均成長率"),
    ("op_margin", "営業利益率", "比率", "稼ぐ力", "営業利益 ÷ 売上高"),
    ("pretax_margin", "税引前利益率", "比率", "稼ぐ力", "日米比較の基準"),
    ("net_margin", "純利益率", "比率", "稼ぐ力", ""),
    ("gross_margin", "売上総利益率", "比率", "稼ぐ力", ""),
    ("roe", "ROE", "比率", "稼ぐ力", "純利益 ÷ 自己資本"),
    ("equity_ratio", "自己資本比率", "比率", "安全性", ""),
    ("fcf", "フリーキャッシュフロー", "通貨", "安全性", "営業CF＋投資CF"),
    ("rnd_ratio", "研究開発費の売上比", "比率", "成長", ""),
    ("employees", "従業員数（連結）", "人", "人", ""),
    ("avg_salary", "平均年間給与（単体）", "円", "人", "日本のみ"),
    ("avg_age", "平均年齢（単体）", "年", "人", "日本のみ"),
    ("female_mgr", "女性管理職比率", "比率", "人", "日本のみ"),
]

# 建設業の細分類
SUBS = {
    "gc": ("ゼネコン・総合建設", "建築と土木をまとめて請け負う"),
    "home": ("ハウスメーカー・住宅", "戸建て・分譲住宅を建てて売る"),
    "plant": ("プラント・エンジニアリング", "発電所・化学プラントなどの設計・調達・建設"),
    "mep": ("設備工事（電気・空調・通信）", "建物やインフラの電気・空調・通信の工事"),
    "civil": ("土木・道路・インフラ", "道路・舗装・海洋・電力線・管路などの工事"),
    "special": ("専門工事・その他", "上のどれにも入らない専門工事や新しい業態"),
}
# 米国の SIC → 細分類（自動）
SIC_SUB = {"1520": "home", "1531": "home", "1540": "gc", "1600": "civil", "1623": "civil", "1731": "mep", "1700": "special"}
# 日本の細分類を本文から推定する言葉（数が多いものを採る）
SUB_WORDS = {
    "home": ["戸建", "注文住宅", "分譲住宅", "住宅の", "住宅事業", "ハウス", "賃貸住宅", "建物賃貸"],
    "plant": ["プラント", "エンジニアリング事業", "EPC"],
    "mep": ["電気設備", "空調", "管工事", "電気工事", "通信工事", "衛生", "設備工事", "電気通信", "通信", "ＮＴＴ", "NTT", "ICT"],
    "civil": ["舗装", "道路", "土木", "海洋", "浚渫", "橋梁", "鉄道", "トンネル", "法面", "地盤"],
    "gc": ["総合建設", "建築工事", "建設事業", "建築事業", "土木事業"],
}

# 事業の種類（日本語の言葉, 英語の言葉）。業種をまたいで共通の言葉。
# 年次報告書の「事業の内容」（数百字の抜き出し）とセグメント名に出てくるかで判定する。
BIZ = {
    # 建設・不動産
    "building": ("建築", ["建築", "建設事業", "総合建設"], [r"\bbuilding construction", r"\bcommercial construction", r"\bgeneral contract"]),
    "civil": ("土木・インフラ工事", ["土木", "舗装", "道路工事", "トンネル", "橋梁", "ダム"], [r"\bcivil\b", r"\bhighway", r"\bbridges?\b", r"\bpaving", r"\binfrastructure (construction|services)"]),
    "housing": ("住宅", ["戸建", "注文住宅", "分譲住宅", "住宅事業", "賃貸住宅"], [r"\bhomebuild", r"\bsingle-family", r"\bhomes\b"]),
    "renovation": ("リフォーム", ["リフォーム", "リノベーション"], [r"\bremodel", r"\brenovation"]),
    "realestate": ("不動産開発・賃貸", ["不動産事業", "不動産賃貸", "不動産の賃貸", "開発事業", "賃貸事業", "建物賃貸", "オフィスビル", "分譲マンション"], [r"\breal estate", r"\bland development", r"\bREIT\b", r"\bleasing of (office|real)"]),
    "mep": ("設備工事（電気・空調・通信）", ["電気設備", "空調", "管工事", "通信工事", "衛生設備", "電気工事", "電話工事"], [r"\belectrical contract", r"\bmechanical contract", r"\bhvac\b", r"\bplumbing"]),
    "energy": ("プラント・エンジニアリング", ["プラント", "エンジニアリング事業", "ＥＰＣ", "EPC"], [r"\bengineering, procurement", r"\bEPC\b", r"\bplants? construction"]),
    "materials": ("建材・セメント", ["建材", "セメント", "生コン", "住宅設備機器"], [r"\baggregates", r"\bcement", r"\bbuilding (products|materials)"]),
    "services": ("設計・コンサル・保守", ["設計", "コンサルティング", "コンサルタント", "維持管理", "点検", "保守"], [r"\bconsulting", r"\bmaintenance services", r"\bengineering services"]),
    # 資源・エネルギー
    "agri": ("農林水産", ["農業", "水産", "漁業", "養殖", "種苗", "林業", "山林"], [r"\bagricultur", r"\bseafood", r"\bfarm", r"\bseeds?\b", r"\btimber"]),
    "resources": ("資源開発（石油・ガス・鉱山）", ["石油", "天然ガス", "原油", "鉱山", "鉱物", "資源開発", "石炭"], [r"\boil and (natural )?gas", r"\bcrude oil", r"\bexploration and production", r"\bmining\b", r"\bminerals?\b", r"\bcoal\b"]),
    "power": ("電力・ガス", ["電力", "発電", "ガス事業", "都市ガス", "電気事業", "送配電"], [r"\belectric utilit", r"\bpower generation", r"\bnatural gas distribution", r"\btransmission and distribution", r"\butility\b"]),
    "renewable": ("再生可能エネルギー", ["再生可能エネルギー", "太陽光", "風力", "バイオマス", "地熱", "蓄電池"], [r"\brenewable (energy|power|electricity|generation)", r"\bsolar (energy|power|panels?|projects?|modules?|farms?)", r"\bwind (energy|power|farms?|turbines?)", r"\bbattery storage", r"\bgeothermal"]),
    # ものづくり
    "food": ("食品・飲料", ["食品", "飲料", "酒類", "乳製品", "調味料", "菓子", "食肉", "ビール"], [r"\bfood", r"\bbeverage", r"\bsnacks?\b", r"\bdairy", r"\bbrew"]),
    "apparel": ("衣料・繊維", ["衣料", "アパレル", "繊維", "衣服", "靴"], [r"\bapparel", r"\bfootwear", r"\btextile", r"\bclothing"]),
    "paper": ("紙・パルプ・包装", ["紙・パルプ", "製紙", "段ボール", "包装", "パッケージ"], [r"\bpaper\b", r"\bpulp", r"\bpackaging", r"\bcontainerboard"]),
    "chemicals": ("化学品・素材", ["化学品", "樹脂", "化成品", "合成", "塗料", "化粧品", "フィルム", "接着剤"], [r"\bchemicals?\b", r"\bresins?\b", r"\bpolymers?", r"\bcoatings", r"\bcosmetics"]),
    "pharma": ("医薬品・バイオ", ["医薬品", "新薬", "創薬", "バイオ", "ワクチン", "治験"], [r"\bpharmaceutical", r"\bdrug candidates?", r"\bclinical (trial|stage)", r"\bbiotech", r"\btherapeutics?", r"\bvaccines?"]),
    "metals": ("鉄鋼・金属", ["鉄鋼", "鋼材", "非鉄", "アルミ", "銅", "金属製品", "特殊鋼", "電線"], [r"\bsteel", r"\baluminum", r"\bcopper", r"\bmetals?\b", r"\bwire and cable"]),
    "machinery": ("機械・装置", ["機械", "工作機械", "産業機械", "建設機械", "装置", "ポンプ", "ベアリング"], [r"\bmachinery", r"\bindustrial equipment", r"\bmachine tools?", r"\bpumps?\b", r"\bcompressors?"]),
    "semis": ("半導体・電子部品", ["半導体", "電子部品", "コンデンサ", "センサー", "液晶", "電子デバイス"], [r"\bsemiconductor", r"\bintegrated circuits?", r"\belectronic components", r"\bchips?\b", r"\bwafers?"]),
    "electronics": ("電機・電子機器", ["電気機器", "電子機器", "家電", "電機", "通信機器", "情報機器", "空調機器"], [r"\bconsumer electronics", r"\belectronic (equipment|products)", r"\bappliances", r"\bnetworking equipment"]),
    "auto": ("自動車・輸送機器", ["自動車", "二輪", "自動車部品", "車両", "造船", "航空機"], [r"\bautomotive", r"\bvehicles?\b", r"\baircraft", r"\baerospace", r"\bshipbuild"]),
    "medical": ("医療機器", ["医療機器", "医療用機器", "診断機器", "医療器具"], [r"\bmedical devices?", r"\bdiagnostic", r"\bsurgical", r"\borthopedic"]),
    # 流通・サービス
    "wholesale": ("卸売・商社", ["卸売", "商社", "専門商社", "総合商社"], [r"\bwholesale", r"\bdistributor", r"\bdistribution of"]),
    "retail": ("小売・店舗", ["小売", "店舗", "スーパーマーケット", "ドラッグストア", "コンビニエンスストア", "ホームセンター", "百貨店"], [r"\bretail", r"\bstores\b", r"\bsupermarkets?", r"\bdepartment stores?"]),
    "ec": ("EC・通販", ["通信販売", "通販", "ＥＣ", "EC", "ネット販売", "オンラインショップ"], [r"\be-?commerce", r"\bonline marketplace", r"\bonline retail"]),
    "restaurant": ("外食", ["飲食店", "外食", "レストラン", "居酒屋", "ファストフード"], [r"\brestaurants?", r"\bfranchise(d)? (restaurant|units)"]),
    "logistics": ("物流・運輸", ["物流", "運送", "倉庫", "海運", "鉄道", "航空", "旅客", "貨物", "バス"], [r"\blogistics", r"\bfreight", r"\bshipping", r"\btrucking", r"\bairlines?", r"\brailroad", r"\bwarehous"]),
    "hotel": ("ホテル・旅行・レジャー", ["ホテル", "旅行", "レジャー", "遊園地", "ゴルフ", "観光"], [r"\bhotels?", r"\bresorts?", r"\bcasinos?", r"\btravel", r"\bcruise"]),
    "healthcare": ("医療・介護サービス", ["介護", "病院", "医療サービス", "調剤", "福祉", "保育"], [r"\bhealthcare services", r"\bhospitals?", r"\bhome health", r"\bsenior living", r"\bnursing"]),
    "hr": ("人材サービス", ["人材派遣", "人材紹介", "人材サービス", "求人", "アウトソーシング"], [r"\bstaffing", r"\brecruit", r"\bhuman capital management", r"\boutsourcing"]),
    "education": ("教育", ["教育", "学習塾", "スクール", "研修"], [r"\beducation", r"\blearning\b", r"\btraining services"]),
    # IT・通信・メディア
    "software": ("ソフトウェア・SaaS", ["ソフトウェア", "ＳａａＳ", "SaaS", "クラウドサービス", "パッケージソフト"], [r"\bsoftware", r"\bSaaS\b", r"\bsubscription", r"\bcloud-based platform"]),
    "itservices": ("ITサービス・システム開発", ["システム開発", "システムインテグレーション", "受託開発", "情報処理", "ＩＴサービス", "ITサービス", "情報サービス"], [r"\bIT services", r"\bsystems integration", r"\bmanaged services", r"\bIT consulting"]),
    "internet": ("ネットサービス・広告", ["インターネット", "広告", "ポータル", "マッチング", "プラットフォーム"], [r"\badvertising", r"\bonline platform", r"\bmarketplace", r"\bsocial media", r"\bsearch engine"]),
    "telecom": ("通信", ["携帯電話", "移動通信", "通信事業", "通信サービス", "ブロードバンド", "固定通信"], [r"\bwireless", r"\btelecommunications services", r"\bbroadband", r"\bfiber"]),
    "media": ("ゲーム・エンタメ・メディア", ["ゲーム", "エンタテインメント", "エンターテインメント", "アニメ", "映画", "音楽", "放送", "出版", "コンテンツ"], [r"\bvideo games?", r"\bentertainment", r"\bstreaming", r"\bbroadcast", r"\bpublishing", r"\bmedia\b"]),
    # 金融
    "banking": ("銀行・預金・貸出", ["銀行業", "預金", "貸出", "融資"], [r"\bbank holding", r"\bdeposits\b", r"\bcommercial bank", r"\bloans? (and|to) "]),
    "securities": ("証券・資産運用", ["証券業", "証券事業", "証券会社", "金融商品取引業", "資産運用", "投資信託", "ファンド", "投資顧問"], [r"\basset management", r"\bbrokerage", r"\binvestment banking", r"\bwealth management", r"\bfunds?\b"]),
    "insurance": ("保険", ["保険"], [r"\binsurance", r"\breinsurance", r"\bunderwrit"]),
    "finance": ("ローン・リース・クレジット", ["ローン", "リース", "クレジット", "信販", "ファイナンス", "金融事業", "決済"], [r"\bmortgage", r"\bconsumer financ", r"\bleasing", r"\bcredit cards?", r"\bpayments?\b", r"\bfinancial services"]),
    "overseas": ("海外事業", ["海外", "米国", "アジア", "欧州", "グローバル"], [r"\binternational operations", r"\boutside the united states", r"\binternationally"]),
}

# 一般的な言葉が多く、1回だけでは決めない種類
BROAD = {"services", "overseas", "realestate", "machinery", "internet", "logistics", "education", "finance", "software", "chemicals", "food", "media", "securities", "power", "retail", "electronics", "hr"}

# セグメント名は短いので、本文では一般的すぎて使えない言葉でも種類を決めてよい
SEG_WORDS = {"金融": "finance", "Financial": "finance", "不動産": "realestate", "Real Estate": "realestate", "化学": "chemicals",
             "エネルギー": "power", "Energy": "power", "情報通信": "itservices", "ＩＴ": "itservices", "物流": "logistics", "Logistics": "logistics",
             "Cloud": "software", "Web Services": "software", "Software": "software", "医療": "healthcare", "Healthcare": "healthcare", "Health Care": "healthcare",
             "Insurance": "insurance", "Bank": "banking", "メディア": "media", "Media": "media"}

# 東証33業種（米国は SIC からの読み替え）→ その業種なら当然営んでいる事業の種類
SECTOR_BIZ = {
    "0050": "agri", "1050": "resources", "2050": "building", "3050": "food", "3100": "apparel", "3150": "paper", "3200": "chemicals",
    "3250": "pharma", "3300": "resources", "3400": "materials", "3450": "metals", "3500": "metals", "3550": "metals", "3600": "machinery",
    "3650": "electronics", "3700": "auto", "3750": "medical", "4050": "power", "5050": "logistics", "5100": "logistics", "5150": "logistics",
    "5200": "logistics", "6050": "wholesale", "6100": "retail", "7050": "banking", "7100": "securities", "7150": "insurance", "7200": "finance",
    "8050": "realestate",
}

# 取り組みテーマ（業種によらない）
THEMES = {
    "ai": ("AI 活用", ["AI", "人工知能", "生成AI", "ＡＩ", "機械学習"], [r"\bAI\b", r"\bartificial intelligence", r"\bmachine learning", r"\bgenerative AI"]),
    "cloud": ("クラウド・データ基盤", ["クラウド", "データ基盤", "データ活用", "基幹システム", "ビッグデータ"], [r"\bcloud", r"\bdata analytics", r"\berp\b", r"\bbig data"]),
    "auto": ("自動化・ロボット", ["自動化", "ロボット", "自動施工", "自律", "自動運転", "ＲＰＡ", "RPA"], [r"\bautomat", r"\brobot", r"\bautonomous"]),
    "iot": ("IoT・センサー", ["IoT", "センサ", "ＩｏＴ"], [r"\biot\b", r"\bsensors?\b", r"\btelematics", r"\bconnected devices"]),
    "twin": ("デジタルツイン・3次元", ["デジタルツイン", "BIM", "CIM", "3次元", "３次元", "メタバース"], [r"\bdigital twin", r"\bbim\b", r"\b3d model", r"\bbuilding information model", r"\bmetaverse"]),
    "drone": ("ドローン・測量", ["ドローン", "測量"], [r"\bdrones?\b", r"\buav\b"]),
    "remote": ("遠隔・リモート", ["遠隔", "リモート"], [r"\bremote(ly)? (monitor|operat|manag|work)", r"\btelehealth", r"\btelemedicine"]),
    "datacenter": ("データセンター", ["データセンター"], [r"\bdata cent"]),
    "security": ("サイバーセキュリティ", ["セキュリティ", "サイバー"], [r"\bcybersecurity", r"\bcyber[- ]attack", r"\binformation security"]),
    "digitalsales": ("デジタル営業・EC・アプリ", ["オンライン", "Web", "ＷＥＢ", "デジタルマーケティング", "アプリ", "ＥＣ", "EC"], [r"\bdigital marketing", r"\bonline\b", r"\bmobile app", r"\be-?commerce"]),
    "fintech": ("キャッシュレス・フィンテック", ["キャッシュレス", "フィンテック", "電子決済", "ＦｉｎＴｅｃｈ", "FinTech", "暗号資産"], [r"\bfintech", r"\bdigital payments?", r"\bmobile payments?", r"\bblockchain", r"\bcrypto"]),
    "dxhr": ("DX人材・リスキリング", ["DX人材", "デジタル人材", "リスキリング", "ＤＸ人材"], [r"\breskill", r"\bupskill", r"\bdigital talent"]),
    "labor": ("省人化・人手不足対策", ["省人化", "省力化", "人手不足", "担い手", "生産性向上", "働き方改革"], [r"\blabor shortage", r"\bproductivity", r"\bskilled labor"]),
    "decarb": ("脱炭素・省エネ", ["脱炭素", "カーボンニュートラル", "ZEB", "ZEH", "CO2", "ＣＯ２", "温室効果ガス", "省エネ"], [r"\bcarbon", r"\bnet[- ]zero", r"\bgreenhouse gas", r"\bemissions", r"\benergy efficien"]),
    "ev": ("EV・電動化・水素", ["電動化", "電気自動車", "ＥＶ", "EV", "水素", "燃料電池"], [r"\belectric vehicles?", r"\bEVs?\b", r"\bhydrogen", r"\bfuel cells?", r"\belectrification"]),
    "circular": ("リサイクル・循環", ["リサイクル", "循環型", "サーキュラー", "再資源化", "廃棄物削減"], [r"\brecycl", r"\bcircular economy", r"\bwaste reduction"]),
}


def load(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def sentences(text: str) -> list[str]:
    return [s.strip() for s in re.split(r"(?<=[。．])|(?<=\.)\s+", text or "") if len(s.strip()) > 8]


SUB_MAIN = {"home": "housing", "gc": "building", "civil": "civil", "mep": "mep", "plant": "energy"}


def clean_segments(segs: list[dict]) -> list[dict]:
    """同じ数字の重複、他のセグメントの合計（小計）の行を除き、「Other」を「その他」にそろえる。"""
    out, seen = [], set()
    for x in segs:
        key = (x.get("sales"), x.get("profit"))
        if key in seen and key != (None, None):
            continue
        seen.add(key)
        if re.fullmatch(r"(?i)other|all other|その他の事業", x["name"].strip()):
            x = {**x, "name": "その他"}
        x = {**x, "name": re.sub(r"^us-gaap_|Member$", "", x["name"])}
        out.append(x)
    for x in list(out):
        rest = [y.get("sales") or 0 for y in out if y is not x]
        if x.get("sales") and len(rest) >= 2 and abs(x["sales"] - sum(rest)) / abs(x["sales"]) < 0.08:
            out.remove(x)  # 小計
    return out


def finder(ja: list[str], en: list[str]):
    pats = [re.compile(re.escape(w)) for w in ja] + [re.compile(p, 0 if re.search(r"[A-Z]{2}", p) else re.I) for p in en]

    def count(text: str) -> int:
        return sum(len(p.findall(text)) for p in pats)

    def first(sents: list[str]) -> str | None:
        # 言葉が出てくる所の前後だけを切り出す（長い文でも、どの言葉で判定したか分かるように）
        for s in sents:
            hits = [m for m in (p.search(s) for p in pats) if m]
            if hits:
                m = min(hits, key=lambda x: x.start())
                a, b = max(0, m.start() - 60), min(len(s), m.end() + 90)
                return ("…" if a else "") + s[a:b] + ("…" if b < len(s) else "")
        return None
    return count, first


BIZ_F = {k: finder(j, e) for k, (_, j, e) in BIZ.items()}
THEME_F = {k: finder(j, e) for k, (_, j, e) in THEMES.items()}


def guess_sub(co: dict, business: str, watch: dict) -> tuple[str, str]:
    w = watch.get(co["id"])
    if w in ("home", "plant"):
        return w, "hand"
    if co["market"] == "us":
        return SIC_SUB.get(str(co.get("sic")), "special"), "sic"
    text = (co["name"] + " ") * 3 + business[:1500]
    score = {k: sum(text.count(x) for x in ws) for k, ws in SUB_WORDS.items()}
    if w == "gc":
        return "gc", "hand"
    best = max(score, key=score.get)
    if score[best] == 0:
        return "special", "text"
    # 建築と土木の両方を手広くやるのがゼネコン
    if best == "civil" and score["gc"] and text.count("建築") >= 3:
        best = "gc"
    return best, "text"


def similar(nodes: list[dict]) -> None:
    """同じ業種（東証33業種）の中で、数字と事業の中身が近い会社を探す。日米それぞれから。"""
    def vec(n):
        m = n["metrics"]
        size = n.get("_yen")
        return [
            math.log10(size) if size and size > 0 else None,
            m.get("pretax_margin", m.get("op_margin")), m.get("roe"), m.get("equity_ratio"), m.get("rev_cagr3"),
        ]
    W = [1.0, 6.0, 3.0, 2.0, 3.0]
    groups: dict[str, list[dict]] = {}
    for n in nodes:
        n["_v"] = vec(n)
        n["_b"] = set(n["business"])
        groups.setdefault(n["sector"], []).append(n)
    for n in nodes:
        if n["_v"][0] is None:
            n["similar"] = []
            continue
        scored = []
        for o in groups[n["sector"]]:
            if o is n or o["_v"][0] is None:
                continue
            d = 0.0
            for a, b, w in zip(n["_v"], o["_v"], W):
                if a is None or b is None:
                    d += 0 if a is None and b is None else w * 0.15
                else:
                    d += w * min(abs(a - b), 3)
            if o["sub"] != n["sub"]:
                d += 2.0
            u = n["_b"] | o["_b"]
            if u:
                d += 1.5 * (1 - len(n["_b"] & o["_b"]) / len(u))
            if set(n["main_business"]) != set(o["main_business"]):
                d += 0.5
            scored.append((d, o))
        scored.sort(key=lambda x: x[0])
        same = [o for _, o in scored if o["market"] == n["market"]][:5]
        cross = [o for _, o in scored if o["market"] != n["market"]][:3]
        n["similar"] = [{"id": o["id"], "name": o["name"], "market": o["market"], "cross": o["market"] != n["market"]} for o in same + cross]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    U = load(DATA / "u" / "companies.json")
    sector_names = U["sectors"]
    watch = {c["id"]: c["sector"] for c in load(DATA / "watchlist.json")["companies"]}

    schema = {
        "updated": U.get("updated"),
        "about": "企業データのオントロジー。日米の上場企業（全業種）について、もの（classes）と関係（relations）、指標・業種・事業の種類・テーマの定義。",
        "base": BASE,
        "classes": {k: {"label": l, "comment": c} for k, (l, c) in CLASSES.items()},
        "relations": {k: {"label": l, "from": a, "to": b} for k, (l, a, b) in RELATIONS.items()},
        "metrics": [{"id": k, "label": l, "unit": u, "group": g, "note": n} for k, l, u, g, n in METRICS],
        "industries": [{"id": k, "label": v, "business_type": SECTOR_BIZ.get(k)} for k, v in sector_names.items()]
        + [{"id": f"2050.{k}", "label": l, "comment": c, "broader": "2050"} for k, (l, c) in SUBS.items()],
        "business_types": [{"id": k, "label": l, "words": j + [re.sub(r"\\b|\\", "", p) for p in e]} for k, (l, j, e) in BIZ.items()],
        "themes": [{"id": k, "label": l, "words": j + [re.sub(r"\\b|\\", "", p) for p in e]} for k, (l, j, e) in THEMES.items()],
        "notes": [
            "対象: 日米の上場企業（日本は EDINET の上場企業、米国は NYSE/Nasdaq 等で年次報告書を出す会社）。業種は東証33業種（米国は SEC の業種コード SIC を読み替え）。",
            "細分類: 建設業だけ。重点38社のハウスメーカー・プラントは手で決めた分類、米国は SIC、日本は事業の内容の言葉から自動で推定。",
            "事業セグメント: 年次報告書の XBRL（日本は有報、米国は 10-K）からセグメントごとの売上（内部取引を含む）と利益を自動で取り出す。取れない会社（単一セグメントなど）は特徴カードの手書き。売上が最大のセグメントの種類を『主力』とする（決まらないときは業種から推定）。",
            "事業の種類とテーマ: 年次報告書の『事業の内容』と DX に触れた文（テーマは、重点38社の日本企業なら『経営方針・対処すべき課題』も）に、決まった言葉が何回出てくるかで判定（一般的な言葉の種類は2回以上、ほかは1回以上）。根拠の文を残す。業種から当然営む事業（銀行なら預金・貸出など）は『業種から』として足す。",
            "親子会社・大株主: 日本は有報の『関係会社の状況』の表（親会社・子会社・関連会社・その他の関係会社、議決権の割合）と『大株主の状況』（上位10位）、米国は 10-K の Exhibit 21（子会社の名前だけ）。上場会社どうしは名前を突き合わせてつなぐ（法人の種類・全角半角・空白をそろえて完全一致）。信託銀行などの名義（信託口・常任代理人）は『信託・名義』として分ける。",
            "似ている会社: 同じ業種の中で、売上規模（対数）・税引前利益率・ROE・自己資本比率・売上の伸び・細分類・事業の種類の重なりの近さ。",
        ],
    }

    nodes, secs = [], {}
    for co in U["companies"]:
        cid = co["id"]
        sec = secs.setdefault(co["sector"], {x["id"]: x for x in (load(DATA / "u" / "sector" / f"{co['sector']}.json") or {}).get("companies", [])})
        t = load(DATA / "u" / "text" / f"{cid}.json") or {}
        ins = load(DATA / "insight" / f"{cid}.json") or {}
        view = load(DATA / "u" / "view" / f"{cid}.json") or {}
        business = t.get("business") or ""
        dx = t.get("dx") or []
        ins_dx = [f"{p.get('title', '')}。{p.get('detail', '')}" for p in (ins.get("dx") or {}).get("points", [])]
        bsents = sentences(business)

        sub, basis = guess_sub(co, business, watch) if co["sector"] == "2050" else (None, None)
        biz = []
        for k, (count, first) in BIZ_F.items():
            n = count(business)
            if n >= (2 if k in BROAD else 1):
                biz.append({"id": k, "n": n, "quote": first(bsents)})
        biz.sort(key=lambda x: -x["n"])

        segs, seg_period, seg_src = [], None, None
        auto = load(DATA / "u" / "seg" / f"{cid}.json") or {}
        if auto.get("items"):
            # 年次報告書の XBRL から自動で取ったもの（内部取引を含むセグメント売上）
            cur = auto.get("currency") or "JPY"
            div, unit = (1e8, "億円") if cur == "JPY" else (1e6, f"百万{cur}")
            r = lambda x: None if x is None else round(x / div)  # noqa: E731
            segs = [{"name": it["name"], "sales": r(it.get("sales")), "profit": r(it.get("profit")), "unit": unit} for it in auto["items"]]
            seg_period = f"{auto.get('period_end', '')[:7]} 期末・{auto.get('profit_label', '利益')}"
            seg_src = {"by": "xbrl", "doc": auto.get("doc"), "url": auto.get("url"), "filed": auto.get("filed")}
        elif (ins.get("segments") or {}).get("items"):
            sg = ins["segments"]
            segs = [{"name": it["name"], "sales": it.get("sales"), "profit": it.get("profit"), "unit": sg.get("unit")} for it in sg["items"]]
            seg_period = f"{sg.get('period', '')}・{sg.get('profit_label') or '利益'}"
            seg_src = {"by": "card"}
        segs = clean_segments(segs)
        for sg_ in segs:
            sg_["types"] = [k for k, (count, _) in BIZ_F.items() if k != "overseas" and count(sg_["name"])]
            sg_["types"] += [k for w, k in SEG_WORDS.items() if w in sg_["name"] and k not in sg_["types"]]
        # 売上がいちばん大きいセグメントの種類を「主力」とする
        top = max(segs, key=lambda x: x.get("sales") or 0) if segs else None
        main_types = set(top["types"]) if top else set()
        main_by = "segment" if main_types else None
        total = sum(max(0, x.get("sales") or 0) for x in segs)
        for sg_ in segs:
            sg_["share"] = round((sg_.get("sales") or 0) / total, 3) if total else None
        for s in segs:  # セグメントの種類は「営む」にも足す
            for k in s["types"]:
                if not any(b["id"] == k for b in biz):
                    biz.append({"id": k, "n": 0, "quote": f"事業セグメント「{s['name']}」"})
        # 業種から当然営む事業（銀行なら預金・貸出）
        sb = SECTOR_BIZ.get(co["sector"])
        if sb and not any(b["id"] == sb for b in biz):
            biz.append({"id": sb, "n": 0, "quote": f"業種（{sector_names.get(co['sector'], '')}）から", "by": "sector"})
        if not main_types and biz:
            # セグメントから決まらない（地域別のセグメント、単一セグメントなど）ときは細分類・業種から推定
            guess = SUB_MAIN.get(sub) if sub else None
            strong = max((b for b in biz if b["id"] not in ("overseas", "services")), key=lambda b: b["n"], default=None)
            sb_n = next((b["n"] for b in biz if b["id"] == sb), 0)
            if guess and any(b["id"] == guess for b in biz):
                main_types = {guess}
            elif strong and strong["n"] >= 3 and strong["n"] > sb_n + 1:
                main_types = {strong["id"]}  # 事業の内容で何度も出てくる（電気機器の業種で半導体を作る会社など）
            elif sb:
                main_types = {sb}
            main_by = "guess" if main_types else None
        for b in biz:
            b["main"] = b["id"] in main_types
        biz.sort(key=lambda x: (not x["main"], -x["n"]))

        themes = []
        pool = ins_dx + dx + bsents
        # 重点38社（日本）は有報の「経営方針・対処すべき課題」も読む（DX の文が少ない会社でも、脱炭素などの取り組みを拾えるように）
        policy = sentences(((load(DATA / "text" / f"{cid}.json") or {}).get("sections") or {}).get("policy") or "") if cid in watch else []
        for k, (count, first) in THEME_F.items():
            n = sum(count(s) for s in ins_dx + dx + policy) + count(business)
            if n >= 1:
                q = first(pool)
                themes.append({"id": k, "n": n, "quote": q or first(policy), "by": "card" if first(ins_dx) else "text" if q else "policy"})
        themes.sort(key=lambda x: -x["n"])

        m = sec.get(cid, {})
        metrics = {k: m.get(k) for k, *_ in METRICS if m.get(k) is not None}
        src = view.get("sources") or {}
        if isinstance(src, list):
            src = src[0] if src else {}
        node = {
            "id": cid, "name": (view.get("name_en") if co["market"] == "us" else None) or view.get("name") or co["name"], "name_en": view.get("name_en"), "market": co["market"],
            "code": co.get("code") or co.get("ticker"), "sector": co["sector"], "sector_name": sector_names.get(co["sector"]), "sub": sub, "sub_basis": basis,
            "watch": cid in watch, "currency": m.get("currency"), "fy_end": m.get("fy_end"),
            "business": [b["id"] for b in biz], "business_ev": biz, "segments": segs, "segment_period": seg_period, "segment_src": seg_src,
            "main_business": sorted(main_types), "main_by": main_by,
            "themes": themes, "metrics": metrics,
            "doc": {"desc": t.get("desc") or src.get("desc"), "url": t.get("url") or src.get("url"), "filed": t.get("filed") or src.get("filed")},
        }
        node["_yen"] = (m.get("revenue") or 0) * FX.get(m.get("currency"), 0) or None
        nodes.append(node)

    similar(nodes)
    lk = build_links(nodes)
    for n in nodes:
        for k in ("_v", "_b"):
            n.pop(k, None)

    # 画面の一覧・質問欄が読む要約（1社1行）
    def brief(n):
        m = n["metrics"]
        mg = m.get("pretax_margin", m.get("op_margin"))
        d = {"id": n["id"], "name": n["name"], "mk": n["market"], "s": n["sector"], "b": n["business"], "mb": n["main_business"],
             "t": {t["id"]: t["n"] for t in n["themes"]}, "rev": m.get("revenue"), "cur": n["currency"],
             "m": None if mg is None else round(mg, 4), "roe": None if m.get("roe") is None else round(m["roe"], 4)}
        if n["sub"]:
            d["sub"] = n["sub"]
        if n["segments"]:
            d["seg"] = len(n["segments"])
        L = n.get("links") or {}
        par = [x["id"] for x in L.get("up", []) if x.get("id") and x["rel"] == "parent"]
        if par:
            d["par"] = par
        kids = [x["id"] for x in L.get("down", []) if x.get("id") and x["rel"] in ("subsidiary", "associate")]
        if kids:
            d["kids"] = kids
        return {k: v for k, v in d.items() if v not in (None, [], {})}

    # 逆引き: 事業の種類・テーマ・細分類・業種 → 会社
    rev = {"business": {k: [] for k in BIZ}, "main": {k: [] for k in BIZ}, "themes": {k: [] for k in THEMES}, "subs": {k: [] for k in SUBS},
           "sectors": {k: [] for k in sector_names}}
    for n in nodes:
        rev["sectors"].setdefault(n["sector"], []).append(n["id"])
        if n["sub"]:
            rev["subs"][n["sub"]].append(n["id"])
        for b in n["business"]:
            rev["business"][b].append(n["id"])
        for b in n["main_business"]:
            rev["main"][b].append(n["id"])
        for t in n["themes"]:
            rev["themes"][t["id"]].append(n["id"])

    index = {"updated": U.get("updated"), "sectors": sector_names, "subs": {k: v[0] for k, v in SUBS.items()},
             "business_types": {k: v[0] for k, v in BIZ.items()}, "themes": {k: v[0] for k, v in THEMES.items()},
             "companies": [brief(n) for n in nodes]}
    # 前の版の出力（建設業だけの construction.json, 1つの graph.jsonld）は片付ける
    for old in ("construction.json", "graph.jsonld"):
        (OUT / old).unlink(missing_ok=True)
    (OUT / "co").mkdir(exist_ok=True)
    (OUT / "graph").mkdir(exist_ok=True)
    keep = set()
    for n in nodes:
        n.pop("_yen", None)
        keep.add(f"{n['id']}.json")
        dump_if_changed(OUT / "co" / f"{n['id']}.json", n)
    for p in (OUT / "co").glob("*.json"):
        if p.name not in keep:
            p.unlink()
    dump(OUT / "schema.json", schema)
    dump(OUT / "graph" / "schema.jsonld", schema_jsonld(schema), compact=True)
    dump(OUT / "index.json", index, compact=True)
    dump(OUT / "themes.json", {"updated": U.get("updated"), **rev}, compact=True)
    by_sec: dict[str, list[dict]] = {}
    for n in nodes:
        by_sec.setdefault(n["sector"], []).append(n)
    for code, ns in by_sec.items():
        dump_if_changed(OUT / "graph" / f"{code}.jsonld", jsonld(schema, ns))
    print(f"全業種 {len(nodes)}社（日本 {sum(n['market'] == 'jp' for n in nodes)}・米国 {sum(n['market'] == 'us' for n in nodes)}）")
    print("建設業の細分類: " + ", ".join(f"{SUBS[k][0]} {len(v)}" for k, v in rev["subs"].items()))
    print("事業の種類: " + ", ".join(f"{BIZ[k][0]} {len(v)}" for k, v in sorted(rev["business"].items(), key=lambda x: -len(x[1]))))
    print("主力: " + ", ".join(f"{BIZ[k][0]} {len(v)}" for k, v in sorted(rev["main"].items(), key=lambda x: -len(x[1]))))
    print("テーマ: " + ", ".join(f"{THEMES[k][0]} {len(v)}" for k, v in sorted(rev["themes"].items(), key=lambda x: -len(x[1]))))
    print(f"セグメントあり {sum(bool(n['segments']) for n in nodes)}社")
    print(f"関係会社・大株主: 読めた {sum('src' in n['links'] for n in nodes)}社、上場会社どうしのつながり {lk['edges']}本、"
          f"上場の親会社がある {sum(any(x['rel'] == 'parent' and 'id' in x for x in n['links']['up']) for n in nodes)}社")


KIND_JA = {"parent": "親会社", "other_related": "その他の関係会社", "subsidiary": "子会社", "associate": "関連会社"}


def build_links(nodes: list[dict]) -> dict:
    """data/u/rel の関係会社・大株主を、上場会社どうしで突き合わせてつなぐ。

    各会社に links = {"up": 親会社・大株主側, "down": 子会社・関連会社・出資先, "holders": 大株主10位まで,
    "n_sub", "n_assoc", "src"} を付ける。上場していない相手は名前だけ（子会社は先頭60社まで）。"""
    # 突き合わせは同じ国の会社どうし（日本の「㈱CCH」と米国の「CCH Holdings」を取り違えないため）
    by_name: dict[tuple[str, str], str | None] = {}
    for n in nodes:
        for nm in {n["name"], n.get("name_en") or "", n.get("name_ja") or ""}:
            k = (n["market"], norm_name(nm))
            if len(k[1]) >= 2:
                by_name[k] = None if k in by_name and by_name[k] != n["id"] else n["id"]
    byid = {n["id"]: n for n in nodes}
    for n in nodes:
        n["links"] = {"up": [], "down": [], "holders": [], "n_sub": 0, "n_assoc": 0}

    def find(name: str, me: str) -> str | None:
        cid = by_name.get((byid[me]["market"], norm_name(re.sub(r"[\(（].*?[\)）]", "", name))))
        return cid if cid and cid != me else None

    def tidy(name: str) -> str:
        name = re.sub(r"[\u200b\u200c\u200d\ufeff]|[\(（]\s*[\)）]", "", name or "")
        name = re.sub(r"^[\(（][^\)）]*(会社|企業)[^\)）]*[\)）]\s*", "", name).strip()  # 「（持分法適用関連会社） 〇〇」
        return name

    def junk(name: str) -> bool:
        return len(name) < 2 or bool(re.fullmatch(r"[\d\s.,、()（）\-–—*※]+", name)) or name.startswith(("(", "（"))

    def add(lst: list, item: dict) -> None:
        key = item.get("id") or item["name"]
        for x in lst:
            if (x.get("id") or x["name"]) == key and x["rel"] == item["rel"]:
                return
        lst.append(item)

    n_edges = 0
    for n in nodes:
        r = load(DATA / "u" / "rel" / f"{n['id']}.json")
        if not r:
            continue
        L = n["links"]
        L["src"] = {"url": r.get("url"), "filed": r.get("filed"), "exhibit": r.get("exhibit")}
        subs = 0
        for a in r.get("affiliates", []):
            a = {**a, "name": tidy(a["name"])}
            if junk(a["name"]):
                continue
            cid = find(a["name"], n["id"])
            item = {"rel": a["kind"], "name": a["name"], "vote": a.get("vote"), "business": a.get("business") or None}
            if cid:
                item["id"] = cid
                n_edges += 1
            item = {k: v for k, v in item.items() if v is not None}
            if a["kind"] in ("parent", "other_related"):
                add(L["up"], item)
                if cid:  # 相手側にも「子会社・関連会社」として
                    add(byid[cid]["links"]["down"], {"rel": "subsidiary" if a["kind"] == "parent" else "associate", "id": n["id"], "name": n["name"],
                                                     "vote": a.get("vote"), "from": "other"})
            else:
                if a["kind"] == "subsidiary":
                    L["n_sub"] += 1
                else:
                    L["n_assoc"] += 1
                if cid or subs < 60:
                    add(L["down"], item)
                    subs += 0 if cid else 1
                if cid:
                    add(byid[cid]["links"]["up"], {"rel": "parent" if a["kind"] == "subsidiary" else "other_related", "id": n["id"], "name": n["name"],
                                                   "vote": a.get("vote"), "from": "other"})
        for h in r.get("shareholders", []):
            if re.search(r"(証券|證券)(株式会社|㈱|\(株\))?$", h["name"]):
                h = {**h, "kind": "trust"}  # 証券会社の名義（顧客の口座分）
            cid = find(h["name"], n["id"]) if h.get("kind") in ("company", "other") else None
            item = {"rank": h["rank"], "name": h["name"], "ratio": h.get("ratio"), "kind": h.get("kind")}
            if cid:
                item["id"] = cid
                n_edges += 1
                add(byid[cid]["links"]["down"], {"rel": "holding", "id": n["id"], "name": n["name"], "ratio": h.get("ratio"), "from": "other"})
            L["holders"].append({k: v for k, v in item.items() if v is not None})
    for n in nodes:  # 同じ相手に「関連会社」と「大株主」の両方があれば1つにまとめる
        down = n["links"]["down"]
        rel_ids = {x["id"]: x for x in down if x.get("id") and x["rel"] != "holding"}
        for x in [x for x in down if x["rel"] == "holding" and x.get("id") in rel_ids]:
            rel_ids[x["id"]]["ratio"] = x.get("ratio")
            down.remove(x)
    for n in nodes:  # 上場会社を先に、割合の大きい順
        n["links"]["down"].sort(key=lambda x: ("id" not in x, x["rel"] == "holding", -(x.get("vote") or (x.get("ratio") or 0) * 100)))
    return {"edges": n_edges}


def jsonld(schema: dict, nodes: list[dict]) -> dict:
    """業種ごとの知識グラフ（JSON-LD）。数字は観測値（Observation）として会社・指標・決算期・出典につなぐ。"""
    g = []
    for n in nodes:
        co = {"@id": f"co:{n['id']}", "@type": "onto:Company", "rdfs:label": n["name"], "onto:market": n["market"], "onto:code": n["code"],
              "onto:inIndustry": [{"@id": f"ind:{n['sector']}"}] + ([{"@id": f"ind:{n['sector']}.{n['sub']}"}] if n["sub"] else []),
              "onto:hasBusiness": [{"@id": f"biz:{b}"} for b in n["business"]],
              "onto:mainBusiness": [{"@id": f"biz:{b}"} for b in n["main_business"]],
              "onto:pursues": [{"@id": f"theme:{t['id']}"} for t in n["themes"]],
              "onto:similarTo": [{"@id": f"co:{s['id']}"} for s in n["similar"]]}
        if n["segments"]:
            co["onto:hasSegment"] = [{"@id": f"co:{n['id']}/seg/{i}", "@type": "onto:Segment", "rdfs:label": s["name"],
                                      "onto:sales": s["sales"], "onto:profit": s["profit"], "onto:unit": s["unit"], "onto:share": s.get("share"),
                                      "onto:segmentType": [{"@id": f"biz:{t}"} for t in s["types"]]} for i, s in enumerate(n["segments"])]
        L = n.get("links") or {}
        for x in L.get("up", []):
            if x.get("id") and x["rel"] == "parent":
                co.setdefault("onto:parentCompany", []).append({"@id": f"co:{x['id']}"})
        for x in L.get("down", []):
            if x["rel"] in ("subsidiary", "associate"):
                key = "onto:subsidiary" if x["rel"] == "subsidiary" else "onto:associate"
                co.setdefault(key, []).append({"@id": f"co:{x['id']}"} if x.get("id") else {"@type": "onto:Company", "rdfs:label": x["name"], "onto:votingRights": x.get("vote")})
        for h in L.get("holders", []):
            holder = {"@id": f"co:{h['id']}"} if h.get("id") else {"rdfs:label": h["name"], "onto:holderKind": h.get("kind")}
            g.append({"@id": f"co:{n['id']}/holder/{h['rank']}", "@type": "onto:Shareholding", "onto:issuer": {"@id": f"co:{n['id']}"},
                      "onto:holder": holder, "onto:rank": h["rank"], "onto:ratio": h.get("ratio")})
        g.append(co)
        doc = None
        if n["doc"].get("url"):
            doc = f"doc:{n['id']}/{n['fy_end'] or 'latest'}"
            g.append({"@id": doc, "@type": "onto:Document", "rdfs:label": n["doc"].get("desc"), "onto:url": n["doc"]["url"], "onto:filed": n["doc"].get("filed")})
        if n["fy_end"]:
            # 数字は直近の通期の値を指標ごとのプロパティで持つ（観測値ノードに分けると業種ごとのファイルが倍になるため）
            co["onto:fiscalPeriodEnd"] = n["fy_end"]
            co["onto:currency"] = n["currency"]
            for k, v in n["metrics"].items():
                co[f"metric:{k}"] = v
            if doc:
                co["onto:source"] = {"@id": doc}
    return {"@context": {"onto": BASE, "co": BASE + "co/", "ind": BASE + "ind/", "biz": BASE + "biz/", "theme": BASE + "theme/",
                         "metric": BASE + "metric/", "period": BASE + "period/", "obs": BASE + "obs/", "doc": BASE + "doc/",
                         "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdfs": "http://www.w3.org/2000/01/rdf-schema#"},
            "@graph": g}


def schema_jsonld(schema: dict) -> dict:
    """辞書（クラス・関係・業種・事業の種類・テーマ・指標）の JSON-LD。"""
    g = []
    for k, c in schema["classes"].items():
        g.append({"@id": f"onto:{k}", "@type": "rdfs:Class", "rdfs:label": c["label"], "rdfs:comment": c["comment"]})
    for k, r in schema["relations"].items():
        g.append({"@id": f"onto:{k}", "@type": "rdf:Property", "rdfs:label": r["label"],
                  "rdfs:domain": {"@id": f"onto:{r['from']}"}, "rdfs:range": {"@id": f"onto:{r['to']}"}})
    for i in schema["industries"]:
        d = {"@id": f"ind:{i['id']}", "@type": "onto:Industry", "rdfs:label": i["label"]}
        if i.get("broader"):
            d["onto:broader"] = {"@id": f"ind:{i['broader']}"}
        g.append(d)
    for b in schema["business_types"]:
        g.append({"@id": f"biz:{b['id']}", "@type": "onto:BusinessType", "rdfs:label": b["label"]})
    for t in schema["themes"]:
        g.append({"@id": f"theme:{t['id']}", "@type": "onto:Theme", "rdfs:label": t["label"]})
    for m in schema["metrics"]:
        g.append({"@id": f"metric:{m['id']}", "@type": "onto:Metric", "rdfs:label": m["label"], "onto:unit": m["unit"], "onto:group": m["group"]})
    return {"@context": {"onto": BASE, "ind": BASE + "ind/", "biz": BASE + "biz/", "theme": BASE + "theme/", "metric": BASE + "metric/",
                         "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdfs": "http://www.w3.org/2000/01/rdf-schema#"},
            "@graph": g}


def dump_if_changed(p: Path, obj) -> None:
    s = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    try:
        if p.read_text(encoding="utf-8") == s:
            return
    except OSError:
        pass
    p.write_text(s, encoding="utf-8")


def dump(p: Path, obj, compact: bool = False) -> None:
    p.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) if compact else json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
