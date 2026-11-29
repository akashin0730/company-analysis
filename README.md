# 建設・住宅 企業分析（company-analysis）

公開URL: https://akashin0730.github.io/company-analysis/

日米の建設（ゼネコン）・ハウスメーカー・プラント企業の決算を、一次情報から集めて比較する静的サイト。

- 日本: EDINET API v2 の有価証券報告書・半期報告書（XBRL→CSV）
- 米国: SEC EDGAR の XBRL companyfacts（10-K・10-Q）と最新 10-K 本文

## 仕組み
1. GitHub Actions（`.github/workflows/update-data.yml`）が毎日 6:00 JST に `scripts/fetch.py` を実行
   - 日本: 前回の続きから EDINET の提出書類一覧を確認し、対象企業の新しい有報・半期報告書だけを取得
   - 米国: 各社の最新提出書類が変わっていれば companyfacts を取り直す
2. 結果を `data/` に JSON で保存してコミット
3. `ANTHROPIC_API_KEY` があれば `scripts/insights.py` が、材料の変わった会社・業界だけ「特徴カード」（一言説明・タグ・事業の柱・DX・戦略・リスク・よくある質問）を Claude で作り `data/insight/` に保存
4. GitHub Pages の画面（`index.html` / `app.js`）はその JSON を読むだけ
5. 自由な質問は `worker/`（Cloudflare Workers）が中継する。API キーは中継側にだけ置き、合言葉を知っている人だけが使える

## 画面
- 入口: 検索窓（会社名・業界・質問）と、売上の伸び×稼ぐ力の「業界マップ」
- 会社（`#co=JP_1812`）: 特徴カード、DX・事業・戦略・リスク・数字・原文のタブ、同業比較、質問欄
- 業界（`#ind=home`）: 日米の中央値比較、1社ずつの並び、質問欄
- 一覧表（`#list`）

## 初期設定
1. Settings → Secrets and variables → Actions に次の2つを登録
   - `EDINET_API_KEY`: EDINET API のキー
   - `SEC_USER_AGENT`: `名前 メールアドレス`（ローマ字。SEC の利用規約で必須）
2. Settings → Pages で「Deploy from a branch」→ `main` / `/(root)`
3. Actions →「決算データの更新」→ Run workflow で `backfill_days` に `1900` を入れて実行（約5年分を取得、数十分）

### 特徴カードと自由質問（任意）
- Secrets に `ANTHROPIC_API_KEY` を足すと、毎日の更新で特徴カードが作られる（初回は全社分で数ドル、その後は決算が出た会社だけ）
- 自由質問の中継: Secrets に `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`・`ASK_PASSCODE`（質問用の合言葉）を足し、Actions →「質問の中継を公開」を実行。表示された `https://company-analysis-ask.<名前>.workers.dev` を `config.js` の `ASK_ENDPOINT` に書く

## 対象企業
`data/watchlist.json` を編集すると増減できる（日本は `code`＝証券コード4桁、米国は `ticker`）。
業種は `gc`（ゼネコン・建設）、`home`（ハウスメーカー）、`plant`（プラント・EPC）、`re`（不動産）。

## データ
- `data/co/<id>.json`: 期間ごとの指標と出典（書類ID・提出日）。新しい書類の値で上書きされる
- `data/view/<id>.json`: 画面用（通期・期中の表、計算指標）
- `data/text/<id>.json`: 最新の年次報告書の本文抜粋（事業内容・経営方針・リスク・経営分析・サステナビリティ・研究開発）
- `data/insight/<id>.json`, `sector_<業種>.json`, `digest.json`: AI が作った特徴カード
- `data/index.json`: 一覧・比較用の最新値
- `data/state.json`: 取得済み書類と確認済み日付

## 注意
- 日本は2024年に四半期報告書が廃止されたため、期中データは半期（それ以前は四半期）。
- 主要な経営指標に営業利益が無い会社（IFRS 企業など）は、損益計算書から当期・前期分のみ取れる。書類が蓄積されると過去分も埋まる。
- 米国の第4四半期は「通期 − 第1〜3四半期」で計算している。
- FCF は「営業CF＋投資CF」。
