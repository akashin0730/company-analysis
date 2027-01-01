#!/usr/bin/env python3
"""ウォッチリストの企業について、EDINET（日本）と SEC EDGAR（米国）から財務データを取得し data/ に保存する。

    python scripts/fetch.py                # 前回の続きから差分取得（GitHub Actions の定期実行用）
    python scripts/fetch.py --backfill-days 1900   # 初回: 約5年分の有報・半期報告書をさかのぼって取得
    python scripts/fetch.py --only us      # 米国だけ

環境変数:
    EDINET_API_KEY   EDINET API v2 のサブスクリプションキー（日本の取得に必須）
    SEC_USER_AGENT   SEC が求める連絡先入り User-Agent（例 "Taro Yamada taro@example.com"）

標準ライブラリだけで動く (Python 3.9+)。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import html
import io
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
TEXT_LIMIT = 30000  # 1節あたりの最大文字数（特徴カード・質問への回答の材料）

# ============================================================== 共通

def log(*a):
    print(*a, file=sys.stderr, flush=True)


def http_get(url: str, headers: dict | None = None, timeout: int = 90) -> bytes:
    req = urllib.request.Request(url, headers=headers or {})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                raise
            if attempt < 4:
                time.sleep(2 ** attempt * 2)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt < 4:
                time.sleep(2 ** attempt * 2)
                continue
            raise
    raise RuntimeError("unreachable")


def read_json(p: Path, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def write_json(p: Path, obj, compact=False):
    p.parent.mkdir(parents=True, exist_ok=True)
    s = json.dumps(obj, ensure_ascii=False, separators=(",", ":") if compact else None,
                   indent=None if compact else 1, sort_keys=False)
    p.write_text(s + "\n", encoding="utf-8")


class _Text(HTMLParser):
    BLOCK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "section"}

    def __init__(self):
        super().__init__()
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self._skip += 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self._skip:
            self._skip -= 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def html_to_text(s: str) -> str:
    p = _Text()
    p.feed(s)
    t = html.unescape("".join(p.parts)).replace("\xa0", " ").replace("　", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n\s*\n+", "\n\n", t)
    return t.strip()


def years_before(d: dt.date, n: int) -> dt.date:
    try:
        return d.replace(year=d.year - n)
    except ValueError:  # 2/29
        return d.replace(year=d.year - n, day=28)


# ============================================================== 指標の保存形式
# 会社ごとに facts[period_key][metric] = {"v": 値, "src": 書類ID, "filed": 提出日} を持ち、
# 新しい提出書類の値で上書きする（訂正・組替を反映）。
# period_key: "FY:2026-03-31" (通期) / "P6:2025-09-30" (期首から6か月) / "Q:2026-06-30" (米国の3か月)

METRICS = ["revenue", "operating_income", "ordinary_income", "pretax_income", "net_income", "equity", "total_assets",
           "equity_ratio", "roe", "eps", "dps", "ocf", "icf", "fcf_ffcf", "capex", "cash", "employees"]


def put(facts: dict, key: str, metric: str, value, src: str, filed: str):
    if value is None:
        return
    cur = facts.setdefault(key, {}).get(metric)
    if cur is None or filed >= cur.get("filed", ""):
        facts[key][metric] = {"v": value, "src": src, "filed": filed}


# ============================================================== 日本 (EDINET API v2)

EDINET = "https://api.edinet-fsa.go.jp/api/v2"
DOC_TYPES = {"120": "有価証券報告書", "140": "四半期報告書", "160": "半期報告書"}


def edinet_key() -> str:
    k = os.environ.get("EDINET_API_KEY", "").strip()
    if not k:
        raise SystemExit("EDINET_API_KEY が設定されていません")
    return k


def edinet_list(day: dt.date) -> list[dict]:
    q = urllib.parse.urlencode({"date": day.isoformat(), "type": 2, "Subscription-Key": edinet_key()})
    data = json.loads(http_get(f"{EDINET}/documents.json?{q}"))
    meta = data.get("metadata", {})
    if str(meta.get("status")) != "200":
        raise SystemExit(f"EDINET エラー ({day}): {meta.get('message') or meta}")
    return data.get("results") or []


def scan_edinet(state: dict, codes: set[str], backfill_days: int):
    """提出書類一覧を日付順にたどり、対象企業の有報・半期・四半期報告書を state に記録する。"""
    today = dt.date.today()
    last = state.get("edinet_scanned_until")
    start = dt.date.fromisoformat(last) + dt.timedelta(days=1) if last else today - dt.timedelta(days=backfill_days)
    if backfill_days and last:
        start = min(start, today - dt.timedelta(days=backfill_days))
    docs = state.setdefault("edinet_docs", {})
    day, n = start, 0
    while day <= today:
        for d in edinet_list(day):
            sec = (d.get("secCode") or "")[:4]
            if sec not in codes or d.get("docTypeCode") not in DOC_TYPES:
                continue
            if d.get("withdrawalStatus") not in (None, "0") or d.get("csvFlag") != "1":
                continue
            if d["docID"] not in docs:
                docs[d["docID"]] = {"code": sec, "type": d["docTypeCode"], "desc": d.get("docDescription"),
                                    "filer": d.get("filerName"), "submitted": d.get("submitDateTime"),
                                    "period_end": d.get("periodEnd"), "done": False}
                log(f"[EDINET] {day} {d.get('filerName')} {d.get('docDescription')}")
        n += 1
        if n % 60 == 0:
            log(f"[EDINET] {day} まで確認")
        time.sleep(0.25)
        day += dt.timedelta(days=1)
    # 当日分は提出が続くので、次回もう一度見る
    state["edinet_scanned_until"] = (today - dt.timedelta(days=1)).isoformat()


def edinet_csv_rows(doc_id: str) -> list[dict]:
    q = urllib.parse.urlencode({"type": 5, "Subscription-Key": edinet_key()})
    blob = http_get(f"{EDINET}/documents/{doc_id}?{q}", timeout=180)
    if not blob.startswith(b"PK"):
        raise RuntimeError(f"CSV を取得できません: {blob[:200]!r}")
    rows: list[dict] = []
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        for name in z.namelist():
            base = name.rsplit("/", 1)[-1]
            if base.startswith("jpcrp") and base.endswith(".csv"):
                rows += list(csv.DictReader(io.StringIO(z.read(name).decode("utf-16")), delimiter="\t"))
    return rows


# 要素名（接頭辞を除いた部分）のパターン。先に書いたものほど優先。
S = r"(IFRS|USGAAP|JMIS)?(SummaryOfBusinessResults|KeyFinancialData)$"
JP_PATTERNS = {
    "revenue": [r"^(NetSales|Revenues?|OperatingRevenues?\d*|TotalRevenues?|NetRevenues?|SalesRevenues?|"
                r"NetSalesOfCompletedConstructionContracts|RevenueFromContractsWithCustomers)" + S,
                r"^(NetSales|Revenue|OperatingRevenue1?|NetSalesIFRS|RevenueIFRS|SalesRevenuesIFRS|TotalNetRevenuesIFRS)$"],
    "operating_income": [r"^OperatingIncome(Loss)?" + S, r"^OperatingProfit(Loss)?" + S,
                         r"^(OperatingIncome|OperatingProfitLossIFRS|OperatingIncomeLossIFRS)$"],
    "ordinary_income": [r"^OrdinaryIncome(Loss)?" + S, r"^OrdinaryIncome$"],
    "pretax_income": [r"^(ProfitLossBeforeTax|IncomeLossBeforeIncomeTaxes|ProfitLossBeforeIncomeTaxes)" + S,
                      r"^(IncomeBeforeIncomeTaxes|ProfitLossBeforeIncomeTaxes|IncomeLossBeforeIncomeTaxes|"
                      r"ProfitLossBeforeTaxIFRS|ProfitLossBeforeTaxFromContinuingOperationsIFRS)$"],
    "net_income": [r"^(ProfitLossAttributableToOwnersOfParent|NetIncomeLossAttributableToOwnersOfParent)" + S,
                   r"^NetIncomeLoss" + S,
                   r"^(ProfitLossAttributableToOwnersOfParent|ProfitLossAttributableToOwnersOfParentIFRS)$"],
    "equity": [r"^EquityAttributableToOwnersOfParent" + S, r"^(ShareholdersEquity|NetAssets)" + S,
               r"^(EquityAttributableToOwnersOfParentIFRS|ShareholdersEquity|NetAssets)$"],
    "total_assets": [r"^TotalAssets" + S, r"^(Assets|AssetsIFRS)$"],
    "equity_ratio": [r"^(EquityToAssetRatio|RatioOfOwnersEquityToGrossAssets)" + S],
    "roe": [r"^RateOfReturnOnEquity" + S],
    "eps": [r"^BasicEarnings(Loss)?PerShare" + S],
    "dps": [r"^DividendPaidPerShare" + S],
    "ocf": [r"^CashFlowsFromUsedInOperatingActivities" + S,
            r"^(NetCashProvidedByUsedInOperatingActivities|NetCashProvidedByUsedInOperatingActivitiesIFRS)$"],
    "icf": [r"^CashFlowsFromUsedInInvestingActivities" + S,
            r"^(NetCashProvidedByUsedInInvestmentActivities|NetCashProvidedByUsedInInvestingActivitiesIFRS)$"],
    "fcf_ffcf": [r"^CashFlowsFromUsedInFinancingActivities" + S,
                 r"^(NetCashProvidedByUsedInFinancingActivities|NetCashProvidedByUsedInFinancingActivitiesIFRS)$"],
    "capex": [r"^(PurchaseOfPropertyPlantAndEquipmentInvCF|PurchaseOfPropertyPlantAndEquipmentInvCFIFRS|"
              r"PurchaseOfPropertyPlantAndEquipmentAndIntangibleAssetsInvCF)$"],
    "cash": [r"^CashAndCashEquivalents" + S],
    "employees": [r"^NumberOfEmployees" + S, r"^NumberOfEmployees$"],
    # 損益計算書の内訳
    "gross_profit": [r"^GrossProfit(Loss)?" + S, r"^(GrossProfit|GrossProfitIFRS|GrossProfitOnCompletedConstructionContracts)$"],
    "sga": [r"^(SellingGeneralAndAdministrativeExpenses|SellingGeneralAndAdministrativeExpensesIFRS)$"],
    "rnd": [r"^ResearchAndDevelopmentExpenses(SGA|IFRS|ResearchAndDevelopmentActivities)?$"],
    # 株式
    "shares": [r"^TotalNumberOfIssuedShares" + S, r"^NumberOfIssuedSharesAsOfFiscalYearEndIssuedSharesTotalNumberOfSharesEtc$"],
    "per": [r"^PriceEarningsRatio" + S],
    "payout": [r"^PayoutRatio" + S],
    "tsr": [r"^TotalShareholderReturn" + S, r"^TotalShareholderReturn$"],
    "price_high": [r"^HighestSharePrice" + S],
    "price_low": [r"^LowestSharePrice" + S],
    # 従業員（提出会社）
    "employees_parent": [r"^NumberOfEmployeesInformationAboutReportingCompanyInformationAboutEmployees$", r"^NumberOfEmployees$"],
    "avg_salary": [r"^AverageAnnualSalaryInformationAboutReportingCompanyInformationAboutEmployees$"],
    "avg_age": [r"^AverageAgeYearsInformationAboutReportingCompanyInformationAboutEmployees$"],
    "avg_tenure": [r"^AverageLengthOfServiceYearsInformationAboutReportingCompanyInformationAboutEmployees$"],
    # 人的資本の指標（提出会社）
    "female_mgr": [r"^RatioOfFemaleEmployeesInManagerialPositionsMetricsOfReportingCompany$"],
    "male_leave": [r"^AllEmployees\w*RatioOfMaleEmployeesTakingChildcareLeaveMetricsOfReportingCompany$",
                   r"^RegularEmployees\w*RatioOfMaleEmployeesTakingChildcareLeaveMetricsOfReportingCompany$",
                   r"^RatioOfMaleEmployeesTakingChildcareLeaveMetricsOfReportingCompany$"],
    "pay_gap": [r"^AllEmployeesDifferencesInWagesBetweenMaleAndFemaleEmployeesMetricsOfReportingCompany$"],
}
JP_UNITS = {"equity_ratio": "pure", "roe": "pure", "employees": "pure", "employees_parent": "pure", "per": "pure",
            "payout": "pure", "tsr": "pure", "female_mgr": "pure", "male_leave": "pure", "pay_gap": "pure",
            "shares": "shares", "avg_age": "*", "avg_tenure": "*"}
# 提出会社（個別）の値だけを使う項目
JP_NONC_ONLY = {"employees_parent"}
# 提出会社（個別）にしか無い項目。連結があっても個別の値を使う
JP_NONC_OK = {"dps", "per", "payout", "tsr", "price_high", "price_low", "shares", "employees_parent", "avg_salary",
              "avg_age", "avg_tenure", "female_mgr", "male_leave", "pay_gap"}
JP_TEXT = {
    "business": "jpcrp_cor:DescriptionOfBusinessTextBlock",
    "policy": "jpcrp_cor:BusinessPolicyBusinessEnvironmentIssuesToAddressEtcTextBlock",
    "risks": "jpcrp_cor:BusinessRisksTextBlock",
    "mdna": "jpcrp_cor:ManagementAnalysisOfFinancialPositionOperatingResultsAndCashFlowsTextBlock",
    "sustainability": "jpcrp_cor:DisclosureOfSustainabilityRelatedFinancialInformationTextBlock",
    "rnd": "jpcrp_cor:ResearchAndDevelopmentActivitiesTextBlock",
}
CTX_RE = re.compile(r"^(Current|Prior(\d+))?(Year|YTD|Quarter|Interim|AccumulatedQ\d)?(Duration|Instant)$")
PARSER_VERSION = 6  # _derive の直しは画面の作り直しだけで反映される  # 解析ロジックを変えたら上げる → 次回実行で既存書類を読み直す
US_PARSER_VERSION = 4  # 米国側の解析を変えたら上げる → 全社取り直す


def _num(s):
    s = (s or "").strip().replace(",", "")
    try:
        return float(s)
    except ValueError:
        return None


def jp_parse_doc(rows: list[dict], doc_type: str):
    """1つの書類の CSV 行から {period_key: {metric: value}} と本文、DEI を返す。"""
    dei = {r["要素ID"].split(":")[-1]: r["値"] for r in rows if r["要素ID"].startswith("jpdei_cor:")}
    fye = dei.get("CurrentFiscalYearEndDateDEI")
    pend = dei.get("CurrentPeriodEndDateDEI") or fye
    fys = dei.get("CurrentFiscalYearStartDateDEI")
    if not fye:
        return {}, {}, dei
    fye_d, pend_d = dt.date.fromisoformat(fye), dt.date.fromisoformat(pend)
    months = None
    if doc_type != "120" and fys:
        s = dt.date.fromisoformat(fys)
        months = (pend_d.year - s.year) * 12 + pend_d.month - s.month + 1

    def period_key(ctx: str):
        parts = ctx.split("_")
        # 人的資本の指標などは「提出日時点」で出る。有報ならその期の値として扱う
        if parts[0] == "FilingDateInstant" and doc_type == "120":
            if any(x != "NonConsolidatedMember" for x in parts[1:]):
                return None, None
            return f"FY:{fye_d.isoformat()}", "NonConsolidatedMember" in parts[1:]
        m = CTX_RE.match(parts[0])
        if not m or (m.group(1) is None and m.group(3) != "Interim"):
            return None, None  # 接頭辞なしは半期報告書の "InterimDuration" 等だけ許す
        members = parts[1:]
        if any(x != "NonConsolidatedMember" for x in members):
            return None, None
        n = int(m.group(2) or 0)
        kind, dur = m.group(3) or "Year", m.group(4)
        nonc = "NonConsolidatedMember" in members
        if kind == "Year":
            return f"FY:{years_before(fye_d, n).isoformat()}", nonc
        if dur == "Instant":  # 半期末・四半期末の時点
            return f"I:{years_before(pend_d, n).isoformat()}", nonc
        if months:
            return f"P{months}:{years_before(pend_d, n).isoformat()}", nonc
        return None, None

    # まず (要素, コンテキスト) → 値 を集める
    cand: dict[str, list] = {}
    for r in rows:
        eid = r["要素ID"]
        local = eid.split(":")[-1]
        if local.endswith("TextBlock"):
            continue
        key, nonc = period_key(r.get("コンテキストID", ""))
        if not key:
            continue
        cand.setdefault(local, []).append((key, nonc, r.get("ユニットID", ""), _num(r["値"])))

    has_cons = any(not nonc for local, items in cand.items() if "SummaryOfBusinessResults" in local
                   for _, nonc, _, _ in items)
    out: dict[str, dict] = {}
    for metric, pats in JP_PATTERNS.items():
        need_unit = JP_UNITS.get(metric)
        for pat in pats:
            rx = re.compile(pat)
            for local, items in cand.items():
                if not rx.search(local):
                    continue
                for key, nonc, unit, v in items:
                    if v is None or (need_unit and need_unit != "*" and unit.lower() != need_unit):
                        continue
                    if need_unit is None and metric not in ("eps", "dps", "price_high", "price_low") and unit.upper() != "JPY":
                        continue
                    # 1株あたりの値も円だけ（ドル建てで開示する会社の値が混ざらないように）
                    if metric in ("eps", "dps", "price_high", "price_low") and not unit.upper().startswith("JPY"):
                        continue
                    if metric in JP_NONC_ONLY and not nonc:
                        continue
                    # 連結を優先。提出会社にしか無い項目は例外
                    if has_cons and nonc and metric not in JP_NONC_OK:
                        continue
                    out.setdefault(key, {}).setdefault(metric, v)
    # 半期報告書の時点項目（総資産・純資産など）は "I:" に入るので、期間キーへ寄せる
    for key in list(out):
        if key.startswith("I:"):
            end = key[2:]
            target = next((k for k in out if not k.startswith(("I:", "FY:")) and k.endswith(end)), None)
            if target:
                for m, v in out[key].items():
                    out[target].setdefault(m, v)
            del out[key]

    texts = {}
    if doc_type == "120":
        for name, eid in JP_TEXT.items():
            for r in rows:
                if r["要素ID"] == eid and (r.get("値") or "").strip():
                    texts[name] = html_to_text(r["値"])[:TEXT_LIMIT]
                    break
    return out, texts, dei


def run_jp(watch: list[dict], state: dict, backfill_days: int):
    jp = [c for c in watch if c["market"] == "jp"]
    codes = {c["code"] for c in jp}
    scan_edinet(state, codes, backfill_days)
    by_code = {c["code"]: c for c in jp}
    docs = state["edinet_docs"]
    if state.get("jp_parser_version") != PARSER_VERSION:
        log(f"[EDINET] 解析ロジック更新 (v{PARSER_VERSION}) のため既存書類を読み直します")
        for d in docs.values():
            d["done"] = False
        state["jp_parser_version"] = PARSER_VERSION
    todo = sorted((k for k, d in docs.items() if not d.get("done")), key=lambda k: docs[k]["submitted"] or "")
    log(f"[EDINET] 未処理の書類 {len(todo)} 件")
    for doc_id in todo:
        meta = docs[doc_id]
        c = by_code.get(meta["code"])
        if not c:
            continue
        p = DATA / "co" / f"{c['id']}.json"
        store = read_json(p, {})
        facts = store.setdefault("facts", {})
        try:
            rows = edinet_csv_rows(doc_id)
        except Exception as e:  # 1件の失敗で全体を止めない
            log(f"[EDINET] {doc_id} 取得失敗: {e}")
            continue
        out, texts, dei = jp_parse_doc(rows, meta["type"])
        filed = (meta.get("submitted") or "")[:10]
        for key, ms in out.items():
            for m, v in ms.items():
                put(facts, key, m, v, doc_id, filed)
        store["accounting"] = dei.get("AccountingStandardsDEI") or store.get("accounting")
        store["name_en"] = dei.get("FilerNameInEnglishDEI") or store.get("name_en")
        srcs = store.setdefault("sources", {})
        srcs[doc_id] = {"type": DOC_TYPES[meta["type"]], "desc": meta.get("desc"), "filed": filed,
                        "url": f"https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?{doc_id}"}
        write_json(p, store, compact=True)
        if texts:
            tp = DATA / "text" / f"{c['id']}.json"
            old = read_json(tp, {})
            if filed >= old.get("filed", ""):
                write_json(tp, {"filed": filed, "doc": doc_id, "source": srcs[doc_id]["url"],
                                "desc": meta.get("desc"), "sections": texts})
        meta["done"] = True
        log(f"[EDINET] {c['name']} {meta.get('desc')} → {len(out)} 期間")
        time.sleep(0.5)


# ============================================================== 米国 (SEC EDGAR)

def sec_headers():
    ua = os.environ.get("SEC_USER_AGENT", "").encode("ascii", "ignore").decode().strip()
    if not ua:
        raise SystemExit("SEC_USER_AGENT（名前とメールアドレス）を設定してください")
    return {"User-Agent": ua, "Accept-Encoding": "identity"}


def sec_json(url: str):
    data = json.loads(http_get(url, sec_headers()))
    time.sleep(0.2)  # SEC の上限は 10 req/s
    return data


US_CONCEPTS = {
    "revenue": (["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax",
                 "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet",
                 "HomeBuildingRevenue", "RevenuesNetOfInterestExpense"], "D"),
    "operating_income": (["OperatingIncomeLoss"], "D"),
    "pretax_income": (["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
                       "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
                       "IncomeLossFromContinuingOperationsBeforeIncomeTaxesDomestic"], "D"),
    "net_income": (["NetIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic", "ProfitLoss"], "D"),
    "eps": (["EarningsPerShareBasic", "EarningsPerShareDiluted"], "D"),
    "dps": (["CommonStockDividendsPerShareDeclared", "CommonStockDividendsPerShareCashPaid"], "D"),
    "equity": (["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"], "I"),
    "total_assets": (["Assets"], "I"),
    "cash": (["CashAndCashEquivalentsAtCarryingValue",
              "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"], "I"),
    "ocf": (["NetCashProvidedByUsedInOperatingActivities",
             "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"], "D"),
    "icf": (["NetCashProvidedByUsedInInvestingActivities",
             "NetCashProvidedByUsedInInvestingActivitiesContinuingOperations"], "D"),
    "fcf_ffcf": (["NetCashProvidedByUsedInFinancingActivities",
                  "NetCashProvidedByUsedInFinancingActivitiesContinuingOperations"], "D"),
    "capex": (["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"], "D"),
    "gross_profit": (["GrossProfit"], "D"),
    "sga": (["SellingGeneralAndAdministrativeExpense"], "D"),
    "rnd": (["ResearchAndDevelopmentExpense", "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost"], "D"),
    "debt": (["LongTermDebtNoncurrent", "LongTermDebt"], "I"),
    "buyback": (["PaymentsForRepurchaseOfCommonStock"], "D"),
    "dividends_paid": (["PaymentsOfDividendsCommonStock", "PaymentsOfDividends"], "D"),
}
# 米国に上場する外国企業（20-F・40-F）は国際会計基準（IFRS）の要素名で出すことが多い
IFRS_CONCEPTS = {
    "revenue": (["Revenue", "RevenueFromContractsWithCustomers", "RevenueFromSaleOfGoods"], "D"),
    "operating_income": (["ProfitLossFromOperatingActivities"], "D"),
    "pretax_income": (["ProfitLossBeforeTax"], "D"),
    "net_income": (["ProfitLossAttributableToOwnersOfParent", "ProfitLoss"], "D"),
    "eps": (["BasicEarningsLossPerShare", "DilutedEarningsLossPerShare"], "D"),
    "equity": (["EquityAttributableToOwnersOfParent", "Equity"], "I"),
    "total_assets": (["Assets"], "I"),
    "cash": (["CashAndCashEquivalents"], "I"),
    "ocf": (["CashFlowsFromUsedInOperatingActivities"], "D"),
    "icf": (["CashFlowsFromUsedInInvestingActivities"], "D"),
    "fcf_ffcf": (["CashFlowsFromUsedInFinancingActivities"], "D"),
    "capex": (["PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities",
               "PurchaseOfPropertyPlantAndEquipment"], "D"),
    "gross_profit": (["GrossProfit"], "D"),
    "rnd": (["ResearchAndDevelopmentExpense"], "D"),
}
ANNUAL_FORMS = ("10-K", "20-F", "40-F")
CUMULATIVE_CF = {"ocf", "icf", "fcf_ffcf", "capex", "buyback", "dividends_paid"}  # 10-Q では期首からの累計で開示される


def _days(x):
    return (dt.date.fromisoformat(x["end"]) - dt.date.fromisoformat(x["start"])).days


def _currency(tax: dict) -> str:
    """報告に使っている通貨（売上・総資産の単位で一番多いもの）。"""
    cnt: dict[str, int] = {}
    for tag in ("Revenues", "Revenue", "RevenueFromContractWithCustomerExcludingAssessedTax",
                "RevenueFromContractsWithCustomers", "Assets"):
        for u, arr in tax.get(tag, {}).get("units", {}).items():
            if re.fullmatch(r"[A-Z]{3}", u):
                cnt[u] = cnt.get(u, 0) + len(arr)
    return max(cnt, key=cnt.get) if cnt else "USD"


def us_facts(cf: dict) -> tuple[dict, dict]:
    allf = cf.get("facts", {})
    gaap, ifrs = allf.get("us-gaap", {}), allf.get("ifrs-full", {})
    use_ifrs = len(ifrs) > len(gaap)
    gaap, concepts = (ifrs, IFRS_CONCEPTS) if use_ifrs else (gaap, US_CONCEPTS)
    ccy = _currency(gaap)
    facts: dict = {}
    fy_ends: set[str] = set()
    def last_end(tag):
        units = gaap.get(tag, {}).get("units", {})
        return max((x["end"] for arr in units.values() for x in arr
                    if str(x.get("form", "")).startswith(ANNUAL_FORMS)), default="")
    for metric, (tags, kind) in concepts.items():
        # 途中でタグを乗り換える企業があるので、最近まで使われているタグを優先
        order = sorted(tags, key=lambda t: (last_end(t)[:4], -tags.index(t)), reverse=True)
        for tag in order:
            units = gaap.get(tag, {}).get("units", {})
            arr = units.get(ccy) or units.get(ccy + "/shares") or next(iter(units.values()), [])
            for x in arr:
                form = str(x.get("form", ""))
                if not form.startswith(("10-K", "10-Q", "20-F", "40-F")):
                    continue
                filed, src, end = x.get("filed", ""), x.get("accn", ""), x["end"]
                if kind == "I":
                    key = f"I:{end}"
                else:
                    if not x.get("start"):
                        continue
                    d = _days(x)
                    if 330 <= d <= 400:
                        if not form.startswith(ANNUAL_FORMS):
                            continue  # 10-Q に紛れ込む通期値（誤タグが多い）は使わない
                        key = f"FY:{end}"
                        fy_ends.add(end)
                    elif 80 <= d <= 100:
                        key = f"Q:{end}"
                    elif metric in CUMULATIVE_CF and 170 <= d <= 280:
                        key = f"P{round(d / 30.4)}:{end}"
                    else:
                        continue
                cur = facts.setdefault(key, {}).get(metric)
                # 先に書いたタグを優先。同じタグ内では新しい提出を優先
                if cur is None or (cur["tag"] == tag and filed >= cur["filed"]):
                    facts[key][metric] = {"v": x["val"], "src": src, "filed": filed, "tag": tag}
    # 発行済株式数（表紙の値）を、その年次報告書の期末に付ける
    # 種類株が複数ある会社は、同じ報告書・同じ日付の値を足す
    sh_sum: dict = {}
    for x in allf.get("dei", {}).get("EntityCommonStockSharesOutstanding", {}).get("units", {}).get("shares", []):
        if not str(x.get("form", "")).startswith(ANNUAL_FORMS):
            continue
        k = (x.get("accn"), x["end"])
        if k in sh_sum:
            if x["val"] not in sh_sum[k]["vals"]:
                sh_sum[k]["vals"].append(x["val"])
        else:
            sh_sum[k] = {**x, "vals": [x["val"]]}
    for x in sh_sum.values():
        x = {**x, "val": sum(x["vals"])}
        d = dt.date.fromisoformat(x["end"])
        fy = max((e for e in fy_ends if 0 <= (d - dt.date.fromisoformat(e)).days <= 200), default=None)
        if fy:
            cur = facts.setdefault(f"FY:{fy}", {}).get("shares")
            if cur is None or x.get("filed", "") >= cur["filed"]:
                facts[f"FY:{fy}"]["shares"] = {"v": x["val"], "src": x.get("accn", ""), "filed": x.get("filed", ""), "tag": "dei"}
    # 時点項目を、同じ期末の期間に寄せる
    for key in [k for k in facts if k.startswith("I:")]:
        end = key[2:]
        for prefix in ("FY:", "Q:"):
            if prefix + end in facts:
                for m, v in facts[key].items():
                    facts[prefix + end].setdefault(m, v)
        del facts[key]
    for k in facts:
        for m in facts[k]:
            facts[k][m].pop("tag", None)
    return facts, {"fy_ends": sorted(fy_ends), "currency": ccy, "ifrs": use_ifrs}


# 本文中の参照（"see Item 1. Business in Part I of this report"）を見出しと取り違えないための目印
_XREF = re.compile(r"""\s*(?:[a-z,;:)\]\u2014\u2013\-"'”’]|(?:in|of|and|or|under|as|to|for|herein)\b)""")


def longest_section(text: str, start: str, end: str) -> str:
    """見出し start から次の end までのうち最も長い範囲。本文中の参照から始まる範囲は除く。"""
    best = ""
    end_rx = re.compile(end, re.I)
    for m in re.finditer(start, text, re.I):
        if _XREF.match(text, m.end()):
            continue
        n = end_rx.search(text, m.end())
        if n and n.start() - m.start() > len(best):
            best = text[m.start():n.start()]
    return best.strip()[:TEXT_LIMIT]


def overview_section(text: str) -> str:
    """Item 見出しの無い年次報告書（統合報告書形式の 20-F など）: 「事業の概要」らしい見出しのうち、
    後ろに文章がいちばん多く続くものから抜き出す。"""
    rx = re.compile(r"\n\s*(business\s+overview|our\s+business(?:es)?|company\s+overview|who\s+we\s+are|"
                    r"about\s+us|business\s+description|overview\s+of\s+the\s+business)\s*\n", re.I)
    best, score = "", 0
    for m in rx.finditer(text):
        body = text[m.start():m.start() + 6000]
        sc = len(re.findall(r"[a-z]{3}\.\s", body))
        if sc > score:
            best, score = body, sc
    return best.strip()[:TEXT_LIMIT] if score >= 5 else ""


def _10k_sections(text: str) -> dict:
    sep = r"\s*[.:\-\u2013\u2014]?\s*"  # "Item 1. Business" / "Item 1: Business" / "Item 1 - Business"
    biz = (r"items?\s*1" + sep + r"(?:(?:and|&)\s*2" + sep + r")?(?:description\s+of\s+(?:the\s+)?|our\s+)?"
           r"business(?:\s*(?:and|&)\s*properties)?")
    business = (longest_section(text, biz, r"item\s*1a" + sep + r"risk\s+factors")
                # リスク要因の項が無い小さな会社: 次の項目（1A・1B・2）まで
                or longest_section(text, biz, r"item\s*(?:1a|1b|2)\b"))
    return {"business": business,
            "risks": longest_section(text, r"item\s*1a\.?\s*risk\s+factors",
                                     r"item\s*1b\.?\s*unresolved|item\s*1c\.?\s*cybersecurity|item\s*2\.?\s*properties"),
            "mdna": longest_section(text, r"item\s*7\.?\s*management.s\s+discussion",
                                    r"item\s*7a\.?\s*quantitative|item\s*8\.?\s*financial\s+statements")}


def run_us(watch: list[dict], state: dict):
    us = [c for c in watch if c["market"] == "us"]
    if not us:
        return
    tickers = json.loads(http_get("https://www.sec.gov/files/company_tickers.json", sec_headers()))
    cik_of = {r["ticker"].upper(): int(r["cik_str"]) for r in tickers.values()}
    seen = state.setdefault("sec_latest", {})
    if state.get("us_parser_version") != US_PARSER_VERSION:
        seen.clear()  # 解析ロジック更新時は全社取り直す
        state["us_parser_version"] = US_PARSER_VERSION
    for c in us:
        cik = cik_of.get(c["ticker"].upper())
        if not cik:
            log(f"[SEC] {c['ticker']} の CIK が見つかりません")
            continue
        try:
            sub = sec_json(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")
            rec = sub["filings"]["recent"]
            latest = next((rec["accessionNumber"][i] for i, f in enumerate(rec["form"])
                           if f in ("10-K", "10-Q", "10-K/A", "10-Q/A")), None)
            p = DATA / "co" / f"{c['id']}.json"
            if latest and seen.get(c["id"]) == latest and p.exists():
                continue  # 新しい決算書類なし
            cf = sec_json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json")
            facts, extra = us_facts(cf)
            store = {"facts": facts, "accounting": "US GAAP", "name_en": cf.get("entityName"), "cik": cik,
                     "sources": {}}
            i10k = next((i for i, f in enumerate(rec["form"]) if f == "10-K"), None)
            if i10k is not None:
                accn = rec["accessionNumber"][i10k]
                url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{accn.replace('-', '')}/{rec['primaryDocument'][i10k]}"
                store["sources"][accn] = {"type": "10-K", "filed": rec["filingDate"][i10k], "url": url,
                                          "desc": f"10-K (期末 {rec['reportDate'][i10k]})"}
                tp = DATA / "text" / f"{c['id']}.json"
                old = read_json(tp, {})
                if old.get("doc") != accn or old.get("limit") != TEXT_LIMIT:
                    raw = http_get(url, sec_headers()).decode("utf-8", errors="replace")
                    time.sleep(0.2)
                    write_json(tp, {"filed": rec["filingDate"][i10k], "doc": accn, "source": url,
                                    "desc": store["sources"][accn]["desc"], "limit": TEXT_LIMIT,
                                    "sections": _10k_sections(html_to_text(raw))})
            write_json(p, store, compact=True)
            seen[c["id"]] = latest
            log(f"[SEC] {c['name']} 更新 ({len(facts)} 期間)")
        except Exception as e:
            log(f"[SEC] {c['ticker']} 失敗: {e}")


# ============================================================== 画面用データの組み立て

def build_views(watch: dict):
    """data/co/*.json の facts から、画面が読む data/view/*.json と data/index.json を作る。"""
    sectors = watch["sectors"]
    index = []
    for c in watch["companies"]:
        store = read_json(DATA / "co" / f"{c['id']}.json", None)
        if not store:
            continue
        facts = {k: {m: v["v"] for m, v in ms.items()} for k, ms in store.get("facts", {}).items()}
        annual, interim = rows_from_facts(facts, c["market"])
        srcs = sorted(store.get("sources", {}).values(), key=lambda s: s.get("filed", ""), reverse=True)
        view = {"id": c["id"], "name": c["name"], "name_en": store.get("name_en"), "market": c["market"],
                "code": c.get("code") or c.get("ticker"), "sector": c["sector"], "sector_name": sectors[c["sector"]],
                "currency": "JPY" if c["market"] == "jp" else "USD", "accounting": store.get("accounting"),
                "annual": annual, "interim": interim, "sources": srcs[:8]}
        write_json(DATA / "view" / f"{c['id']}.json", view, compact=True)
        index.append(_summary(view))
    write_json(DATA / "index.json", {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                                     "sectors": sectors, "companies": index})


def rows_from_facts(facts: dict, market: str) -> tuple[list, list]:
    """{period_key: {metric: 値}} から画面用の通期・期中の行を作る。"""
    annual, interim = [], []
    for key, ms in facts.items():
        kind, end = key.split(":", 1)
        row = {"end": end, **{m: v for m, v in ms.items() if not m.startswith("_")}}
        if kind == "FY":
            annual.append(row)
        elif kind == "Q" or kind.startswith("P"):
            row["months"] = 3 if kind == "Q" else int(kind[1:])
            interim.append(row)
    annual = [r for r in sorted(annual, key=lambda r: r["end"]) if "revenue" in r or "net_income" in r]
    interim = [r for r in sorted(interim, key=lambda r: r["end"]) if "revenue" in r or "net_income" in r]
    if market == "us":
        interim = _us_add_q4(annual, [r for r in interim if r["months"] == 3])
    _derive(annual, market)
    _derive(interim, market)
    if market == "jp":
        _adjust_dps(annual)
    return annual[-10:], interim[-12:]


def _adjust_dps(rows: list[dict]):
    """日本: 株式分割・併合のあった会社の 1株配当を、EPS と同じ「今の株数」の物差しに直して dps_adj に入れる（分割の影響がある期だけ）。
    有報の EPS は分割をさかのぼって調整した値、1株配当はその期の実額なので、そのまま割ると配当性向が分割の倍率だけずれる
    （大豊建設 2025年3月期: 147円 ÷ 41.91円 = 351%。5分割を直すと 29.4円 ÷ 41.91円 = 70.2%で、短信の連結と一致）。
    倍率は (純利益 ÷ EPS) ÷ その期末の発行済株式数。配当もすでに調整ずみで開示する会社があるので、
    新しい期から順に、次の期の配当に近いほうを選ぶ。"""
    sp = [1, 1.5, 2, 3, 4, 5, 6, 10, 15, 20, 25]
    facs = sorted({a * b for a in sp for b in sp if a * b <= 100 and (1.5 not in (a, b) or a * b <= 7.5)} | {1 / 5, 1 / 10, 1 / 20, 1 / 50, 1 / 100})
    dist = lambda a, b: abs(math.log(a / b))
    nxt, nk = None, 1  # 1つ新しい期の、直したあとの配当・倍率
    ref = 0.95         # 直近で分かっている (純利益÷EPS)÷(株式数×倍率)。自己株式の分だけ1より小さい
    for i in range(len(rows) - 1, -1, -1):
        r, d = rows[i], rows[i].get("dps")
        imp, sh = _implied_shares(r), r.get("shares")
        x = imp / sh if imp and sh else None
        k = 1
        # 0.45〜1.2倍は、自己株式が多いか期中に株数が変わっただけ。5分の1より大きい併合も見分けられないので触らない。1000倍は株数の単位違い
        if x is None:
            k = nk
        elif not 0.25 <= x <= 1.3:
            c = [f for f in facs if f != 1 and 0.8 <= x / f <= 1.07]
            k = min(c, key=lambda f: dist(x / f, ref) + (0 if f == nk else 0.05) + (0 if f in sp or 1 / f in sp else 0.06)) if c else 1  # 1回の分割でありえる倍率（15など）を、重ねた分割（4×4=16）より優先
        if x and 0.8 <= x / k <= 1.07:
            ref = x / k
        nk = k
        if not d or d <= 0:
            continue
        adj = d / k
        if k != 1:
            p, eps = r.get("payout"), r.get("eps") or 0
            # 有報の配当性向（単体）が分かれば、それに近いほうかどうかも手がかりにする
            own = (lambda v: dist(v / eps, p)) if p and p > 0 and eps > 0 else (lambda v: 0)
            if own(d) < 0.005 and p and p > 0 and eps > 0:  # 有報の配当性向とぴたり合う＝配当とEPSは同じ基準（優先株の配当で株数がずれて見えるだけ）
                done = True
            elif nxt:
                done = dist(d, nxt) + own(d) < dist(adj, nxt) + own(adj)
            else:  # 最新期: 前の期の実額から倍率ぶん動いていれば、もう調整ずみ
                prev = next((q["dps"] for q in reversed(rows[:i]) if q.get("dps")), None)
                done = bool(prev) and dist(d * k, prev) + own(d) < dist(d, prev) + own(adj)
            if done:
                adj = d
        if adj != d:
            r["dps_adj"] = round(adj, 4)
        nxt = adj


def payout_ratio(r: dict):
    """連結の配当性向（分割を調整した1株配当 ÷ 連結の1株利益）。有報の配当性向は提出会社単体（持株会社だと単体の利益）なので、計算できないときだけ使う"""
    d = r.get("dps_adj", r.get("dps"))
    return d / r["eps"] if d is not None and (r.get("eps") or 0) > 0 else r.get("payout")


def _us_add_q4(annual: list[dict], quarters: list[dict]) -> list[dict]:
    """10-K には第4四半期単独の値が無いので、通期 − 第1〜3四半期 で補う（フロー項目のみ）。"""
    flows = ["revenue", "operating_income", "pretax_income", "net_income"]
    qs = {q["end"]: q for q in quarters}
    for a in annual:
        end = dt.date.fromisoformat(a["end"])
        inside = [q for q in quarters if 20 < (end - dt.date.fromisoformat(q["end"])).days < 300]
        if len(inside) != 3 or a["end"] in qs:
            continue
        q4 = {"end": a["end"], "months": 3, "derived": True}
        for m in flows:
            if a.get(m) is not None and all(q.get(m) is not None for q in inside):
                q4[m] = a[m] - sum(q[m] for q in inside)
        for m in ("equity", "total_assets", "cash"):
            if a.get(m) is not None:
                q4[m] = a[m]
        if "revenue" in q4:
            qs[a["end"]] = q4
    return sorted(qs.values(), key=lambda r: r["end"])


_SPLITS = [2, 3, 4, 5, 10, 20, 25, 50, 100, 1000]
_SPLITS = sorted(_SPLITS + [1 / x for x in _SPLITS])
_ODD_SPLITS = [6, 15]  # めずらしい倍率（フジクラの6分割、東京海上・SHIFT の15分割）。増資で株数が動いた会社と紛れるので、併合（1/6・1/15）は見ず、許容幅も狭くする


def split_factor(x: float | None, tol: float = 0.07):
    """x が株式分割（併合）の倍率らしければその倍率、そうでなければ None。
    大きな倍率（5倍以上）は、同じ年の自社株買いなどでずれやすいので許容幅を広げる。"""
    if not x or x <= 0:
        return None
    for f in _SPLITS:
        t = tol if 1 / 4 < f < 4 else max(tol, 0.12)
        if abs(x / f - 1) <= t:
            return f
    return next((f for f in _ODD_SPLITS if abs(x / f - 1) <= 0.03), None)


def _implied_shares(r: dict):
    eps, ni = r.get("eps"), r.get("net_income")
    if not eps or not ni or (eps > 0) != (ni > 0) or abs(eps) < 0.01:
        return None
    return ni / eps


def _clean(rows: list[dict], market: str = ""):
    """開示の単位違い・入力の誤りと思われる値を直す（直せないものは外す）。"""
    shares = None
    for i, r in enumerate(rows):
        shares = r.get("shares") or shares
        # 日本の最新期: EPS が 純利益 ÷ 発行済株式数 と大きく食い違い、株式分割でも説明できないものは外す
        # （PER・時価総額の計算に使うため。過去の期は分割前の株式数と比べることになるので見ない）
        if market == "jp" and shares and "months" not in r and i == len(rows) - 1:
            imp = _implied_shares(r)
            if imp:
                x = imp / shares
                ok = 0.45 <= x <= 1.6 or any(0.8 <= x / f <= 1.07 for f in _SPLITS + [1 / f for f in _SPLITS] + _ODD_SPLITS)
                if not ok:
                    r["eps_dropped"] = r.pop("eps")
        s = r.get("avg_salary")
        if s is not None:
            if s < 1e5:
                s *= 1000  # 千円で入っている
            r["avg_salary"] = s
            if not (1.5e6 <= s <= 5e7):
                r.pop("avg_salary")
        for k in ("female_mgr", "pay_gap"):
            if r.get(k) is not None and r[k] > 1.5:
                r[k] /= 100  # % で入っている
            if r.get(k) is not None and not (0 <= r[k] <= 1.5):
                r.pop(k)
        if r.get("male_leave") is not None:
            if r["male_leave"] > 5:
                r["male_leave"] /= 100
            if not (0 <= r["male_leave"] <= 5):
                r.pop("male_leave")
        if r.get("tsr") is not None and r["tsr"] <= 0:
            r.pop("tsr")
        if r.get("avg_age") is not None and not (18 <= r["avg_age"] <= 75):
            r.pop("avg_age")


def _split_adjust(rows: list[dict]):
    """株式分割の前後で1株あたり利益（EPS）の基準がばらばらになるのを、最新の期の基準にそろえる。
    純利益 ÷ EPS（＝実質の株式数）が前の年から分割の倍率ほど変わっていたら分割とみなす。"""
    cum, prev = 1.0, None
    for r in reversed(rows):
        s = _implied_shares(r)
        if s is not None and prev is not None:
            f = split_factor(prev / s)
            if f and f != 1:
                cum *= f
        if s is not None:
            prev = s  # 次の比較は、その年の（調整前の）株式数どうしで行う
        if cum != 1:
            if r.get("eps") is not None:
                r["eps"] = r["eps"] / cum
            r["split_adj"] = cum
    # 配当は開示の実額のまま（分割後の基準に直していない）


def _derive(rows: list[dict], market: str = ""):
    _clean(rows, market)
    # 米国の 10-K は分割を過去にさかのぼって直して開示するので、日本だけ
    if market == "jp" and rows and "months" not in rows[-1]:
        _split_adjust(rows)
    prev = None
    for r in rows:
        rev = r.get("revenue")
        if rev:
            if r.get("operating_income") is not None:
                r["op_margin"] = r["operating_income"] / rev
            if r.get("pretax_income") is not None:
                r["pretax_margin"] = r["pretax_income"] / rev
            if r.get("net_income") is not None:
                r["net_margin"] = r["net_income"] / rev
        if r.get("equity_ratio") is None and r.get("equity") and r.get("total_assets"):
            r["equity_ratio"] = r["equity"] / r["total_assets"]
        if r.get("roe") is None and r.get("net_income") is not None and r.get("equity") and "months" not in r:
            avg = (r["equity"] + prev["equity"]) / 2 if prev and prev.get("equity") else r["equity"]
            r["roe"] = r["net_income"] / avg
        if r.get("ocf") is not None and r.get("icf") is not None:
            r["fcf"] = r["ocf"] + r["icf"]
        if rev:
            if r.get("gross_profit") is not None:
                r["gross_margin"] = r["gross_profit"] / rev
            if r.get("rnd") is not None:
                r["rnd_ratio"] = r["rnd"] / rev
        if r.get("employees") and rev and "months" not in r:
            r["rev_per_emp"] = rev / r["employees"]
        prev = r


# 株価（data/u/prices.json、全業種データの更新で毎週作る）から時価総額の概算。app.js の valuation() と同じ考え方
_PRICES = None
NET_SHARES: dict[str, int] = {}  # market_cap() で使った、自己株式を除く株式数（日本）。universe.py が data/u/shares.json に書き、画面が読む
_SPLITS = [y for f in (2, 3, 4, 5, 10, 20, 25, 50, 100, 1000) for y in (f, 1 / f)]


def _prices() -> dict:
    global _PRICES
    if _PRICES is None:
        _PRICES = (read_json(DATA / "u" / "prices.json", {}) or {}).get("p", {})
    return _PRICES


def _split_factor(x):
    if not x or x <= 0:
        return None
    # 純利益 ÷ EPS（期中平均・自己株式を除く）は発行済株式数より少し小さいので、下側を広めに見る
    return next((f for f in _SPLITS + _ODD_SPLITS if 0.8 <= x / f <= 1.07), None)


def own_ratio(x: float, imp: float | None) -> tuple[float | None, bool]:
    """発行済株式のうち自己株式を除いた割合と、EPS から逆算した株数とじかに合うか（合えば株式分割の調整は要らない）。
    x = 大株主の表から逆算した「自己株式を除く株数」÷ 発行済株式数、imp =（純利益 ÷ EPS）÷ 発行済株式数。"""
    if 0.2 <= x <= 1.005 and imp and abs(x / imp - 1) <= 0.07:
        return min(x, 1.0), True
    if 0.8 <= x <= 1.005:
        return min(x, 1.0), False
    # 発行済株式数と EPS は分割後、大株主の表は期末（分割前）の株数の会社（佐藤食品工業 2026年3月期）。倍率を外すと EPS の株数に合う
    if x < 0.8 and imp:
        f = next((f for f in _SPLITS if x / f <= 1.005 and abs(x / f / imp - 1) <= 0.05), None)
        if f:
            return min(x / f, 1.0), True
    # 株数の片方だけが株式分割後の値・1000株単位など。倍率を外すとほぼ1か、EPS から見た割合に合うときだけ使う
    k, ki = _split_factor(x), _split_factor(imp)
    if k and x / k <= 1.005 and (x / k >= 0.97 or ki and abs(x / k / (imp / ki) - 1) <= 0.05):
        return min(x / k, 1.0), False
    # 1を超えるのは優先株・議決権の数え方の違いなどで、自己株式の割合は分からない
    return (x, False) if 0.2 <= x < 0.8 else (None, False)


def _own_ratio(v: dict) -> tuple[float | None, bool]:
    """有報の「大株主の状況」の割合は自己株式を除いた株数が分母なので、持ち株数 ÷ 割合 でその株数が分かる。"""
    rel = read_json(DATA / "u" / "rel" / f"{v['id']}.json", {}) or {}
    # 有報のあとの変化を重ねた一覧（scripts/holders.py）ではなく、有報のままの一覧を使う
    H = [h for h in rel.get("shareholders_doc") or rel.get("shareholders") or [] if h.get("shares") and h.get("ratio")]
    r = next((r for r in reversed(v["annual"]) if r.get("shares") and r["end"] < (rel.get("filed") or "")), None)
    if not H or not r:
        return None, False
    end = dt.date.fromisoformat(r["end"])
    if (dt.date.fromisoformat(rel["filed"]) - end).days > 200 or (dt.date.fromisoformat(v["annual"][-1]["end"]) - end).days > 400:
        return None, False
    imp = r["net_income"] / r["eps"] / r["shares"] if r.get("eps") and r.get("net_income") else None
    return own_ratio(sum(h["shares"] for h in H) / sum(h["ratio"] for h in H) / r["shares"], imp if imp and imp > 0 else None)


def cap_shares(v: dict, a: dict) -> tuple[float | None, bool]:
    """時価総額に使う株式数（日本は自己株式を除く）と、自己株式を除けたか。a は EPS のある直近の期。"""
    end = dt.date.fromisoformat(a["end"])
    sh = next((r["shares"] for r in reversed(v["annual"]) if r.get("shares")
               and abs((dt.date.fromisoformat(r["end"]) - end).days) <= 400), None)
    implied = a["net_income"] / a["eps"] if a["eps"] else None
    if not sh:
        return implied, False  # EPS の株数は、もともと自己株式を除いている
    own, fits = _own_ratio(v) if v["market"] == "jp" else (None, False)
    if fits:
        return sh * own, True
    shares = sh
    if implied and implied > 0:
        k = _split_factor(implied / sh)
        if k and v["market"] == "jp":
            shares = sh * k
        elif k or implied / sh < 0.45 or implied / sh > 1.6:
            # 日本: EPS と株式数がかみ合わない（開示の誤りなど）ので出さない。米国: 株式数の単位違いが多いので 純利益 ÷ EPS を使う
            if v["market"] == "jp":
                return None, False
            shares = implied
    return shares * (own or 1), own is not None


def market_cap(v: dict) -> dict:
    """{market_cap, price, price_date}。株価と決算の通貨が違う（米国上場の外国企業）・EPSと株式数がかみ合わない会社は出さない。"""
    pr = _prices().get(v["id"])
    a = next((r for r in reversed(v["annual"]) if r.get("eps") is not None and r.get("net_income") is not None), None)
    # 米国上場の外国企業は ADR（1株預託証券 = 原株の何株分かが会社ごとに違う）が多いので出さない
    same = v["currency"] == ("JPY" if v["market"] == "jp" else "USD") and not (
        v["market"] == "us" and (v.get("country") or v.get("accounting") == "IFRS"))
    if not pr or not a or not same:
        return {}
    if len(pr) > 3 and pr[3] and a["end"] == pr[1]:  # 日本: 株価を出すのに使った有報の1株利益にそろえる（半期報告書で直された値だと株数が合わないことがある）
        a = {**a, "eps": pr[3]}
    shares, net = cap_shares(v, a)
    if not shares or shares <= 0:
        return {}
    eq = next((r["equity"] for r in reversed(v["annual"]) if r.get("equity") is not None), None)
    if eq and eq > 0 and not 0.02 <= pr[0] * shares / eq <= 200:
        return {}  # 純資産の0.02倍未満・200倍超は、株式併合・分割の取り違えなどの可能性が高い
    if net:
        NET_SHARES[v["id"]] = round(shares)
    return {"market_cap": round(pr[0] * shares), "price": pr[0], "price_date": pr[1]}


def _summary(v: dict) -> dict:
    a = v["annual"]
    last = a[-1] if a else {}
    prev = a[-2] if len(a) >= 2 else {}
    base3 = a[-4] if len(a) >= 4 else {}

    def growth(x, y):
        return x / y - 1 if x is not None and y not in (None, 0) and y > 0 else None
    cagr = None
    if last.get("revenue") and base3.get("revenue") and base3["revenue"] > 0 and last["revenue"] > 0:
        cagr = (last["revenue"] / base3["revenue"]) ** (1 / 3) - 1
    # 直近の中間/四半期の前年同期比
    li = v["interim"][-1] if v["interim"] else None
    yoy_i = None
    if li:
        ly = years_before(dt.date.fromisoformat(li["end"]), 1)
        same = next((r for r in v["interim"] if r["months"] == li["months"]
                     and abs((dt.date.fromisoformat(r["end"]) - ly).days) < 20), None)
        if same:
            yoy_i = growth(li.get("revenue"), same.get("revenue"))
    eq = next((r["equity"] for r in reversed(a) if r.get("equity") is not None), None)
    mc = market_cap(v)
    return {"id": v["id"], "name": v["name"], "name_en": v.get("name_en"), "market": v["market"], "code": v["code"], "sector": v["sector"],
            "currency": v["currency"], "fy_end": last.get("end"), "revenue": last.get("revenue"),
            "operating_income": last.get("operating_income"), "net_income": last.get("net_income"),
            "rev_growth": growth(last.get("revenue"), prev.get("revenue")), "rev_cagr3": cagr,
            "op_margin": last.get("op_margin"), "pretax_margin": last.get("pretax_margin"), "net_margin": last.get("net_margin"), "roe": last.get("roe"),
            "equity_ratio": last.get("equity_ratio"), "fcf": last.get("fcf"),
            # 純資産（親会社の株主に帰属する持分。無ければ純資産合計）と時価総額・PBR
            "equity": eq, **mc,
            "payout": payout_ratio(last), "pbr": mc["market_cap"] / eq if mc and eq and eq > 0 else None,
            "employees": last.get("employees"), "avg_salary": last.get("avg_salary"), "avg_age": last.get("avg_age"),
            "rnd_ratio": last.get("rnd_ratio"), "gross_margin": last.get("gross_margin"), "shares": last.get("shares"),
            "female_mgr": last.get("female_mgr"),
            "latest_interim_end": li["end"] if li else None, "latest_interim_months": li["months"] if li else None,
            "latest_interim_yoy": yoy_i}


# ============================================================== main

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--backfill-days", type=int, default=int(os.environ.get("BACKFILL_DAYS") or 0),
                    help="日本: 何日前までさかのぼって書類一覧を確認するか（初回は 1900 程度）")
    ap.add_argument("--only", choices=["jp", "us", "views"])
    a = ap.parse_args(argv)
    watch = read_json(DATA / "watchlist.json", None)
    state = read_json(DATA / "state.json", {})
    try:
        if a.only in (None, "us"):
            run_us(watch["companies"], state)
        if a.only in (None, "jp"):
            if not state.get("edinet_scanned_until") and not a.backfill_days:
                a.backfill_days = 400
            run_jp(watch["companies"], state, a.backfill_days)
    finally:
        write_json(DATA / "state.json", state)
        build_views(watch)


if __name__ == "__main__":
    main()
