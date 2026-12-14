# サクッと企業分析（company-analysis）

公開URL: https://akashin0730.github.io/company-analysis/

日米の上場企業 約9,000社（全業種）の決算と開示を、一次情報から集めて比較する静的サイト。会社名・業界・聞きたいことを検索窓に入れると、ブラウザの中で集計して答える。建設（ゼネコン）・ハウスメーカー・プラントの重点38社は特徴カードつきで詳しく見られる。

- 日本: EDINET API v2 の有価証券報告書・半期報告書（XBRL→CSV）
- 米国: SEC EDGAR の XBRL companyfacts（10-K・10-Q）と最新 10-K 本文

## 仕組み
1. GitHub Actions（`.github/workflows/update-data.yml`）が毎日 6:00 JST に `scripts/fetch.py` を実行
   - 日本: 前回の続きから EDINET の提出書類一覧を確認し、対象企業の新しい有報・半期報告書だけを取得
   - 米国: 各社の最新提出書類が変わっていれば companyfacts を取り直す
2. 結果を `data/` に JSON で保存してコミット
3. 「特徴カード」（一言説明・主要な数字・事業別の売上と利益・DX・戦略・リスク・よくある質問）は、Claude のプロジェクトで開示本文を読んで作り、`data/insight/` に保存する。追加の料金がかかる外部サービスは使わない
4. GitHub Pages の画面（`index.html` / `app.js`）はその JSON を読むだけ
5. 画面の質問欄は、用意してある回答に近いものがあればそれを出し、無ければ `ask.js` が質問の言葉を `data/onto/vocab.json`（国・業種・指標・話題の辞書）で読み取り、決算データ（`data/index.json`・`data/u/sector/`・`data/onto/`）をブラウザの中で集計して、文章・棒グラフ・表で答える（例:「半導体で利益率が高い会社は？」「日米の銀行を比べて」「AIに取り組む小売の会社は？」「再生可能エネルギーを営む会社は？」「トヨタの利益率」）。会社ページでは主語を省いた質問をその会社のことと読み、大株主・親会社・子会社（`data/onto/co/`・`data/u/rel/`）、事業別・地域別の数字（特徴カード・`data/u/seg/`）、決算の推移・配当・株価（`data/view/`・`data/u/view/`・`data/u/prices.json`）、事業の内容・方針・リスク・競合から答える（vocab.json の `company_topics`）。答えられない質問には答えられる質問を並べる。言い換えを増やすときは vocab.json に語を足す

## 画面
- 入口: 検索窓（会社名・業界・質問）と、売上の伸び×稼ぐ力の「業界マップ」
- 会社（`#co=JP_1812`）: 特徴カード、DX・事業・戦略・リスク・数字・原文のタブ、同業比較、質問欄
- 業界（`#ind=home`）: 日米の中央値比較、1社ずつの並び、質問欄
- 一覧表（`#list`）
- シナリオで試す（`#sim=JP_1928`）: 「利益率を上げる・買収する・売る・伸ばす・新しく出る」の打ち手を組み合わせたシナリオを、直近の決算・事業セグメント（`data/u/seg`）・同業の利益率・株価（買収価格）でブラウザ内で計算し、結果から「次の一手」（財務の目標を超えたら売却と組み合わせる、効く2つを足す、弱気の場合、など）を決まったルールで出して回を重ねる。会社ページの「シナリオで試す」、または質問欄で「〜を進化させるには？」のような戦略の問いから入る。数字はカードの中で変えられ、ブラウザに保存される。
  - `data/sim/<id>.json`（シナリオ集）は Claude がスレッドで開示資料を読んで手書きする（`by: "hand"`）: `question`, `lead`, `context[]`, `assumptions{de, de_target, debt, rate, note}`, `peer{ids|sub,market}`, `divest_pool[]`, `scenarios[{key, title, short, why, read, levers[{type, p}]}]`, `insights[{title, detail}]`。無い会社は最初の4シナリオを自動で作る。
- つながり（`#rel=sec:7050+theme:ai` のように掛け合わせ）: 日米の全業種の会社を、業種・主力事業・営む事業・取り組みテーマ（建設業は細分類も）で絞り込む。会社ページの「つながり」タブ

## 初期設定
1. Settings → Secrets and variables → Actions に次の2つを登録
   - `EDINET_API_KEY`: EDINET API のキー
   - `SEC_USER_AGENT`: `名前 メールアドレス`（ローマ字。SEC の利用規約で必須）
2. Settings → Pages で「Deploy from a branch」→ `main` / `/(root)`
3. Actions →「決算データの更新」→ Run workflow で `backfill_days` に `1900` を入れて実行（約5年分を取得、数十分）

## 対象企業
`data/watchlist.json` を編集すると増減できる（日本は `code`＝証券コード4桁、米国は `ticker`）。
業種は `gc`（ゼネコン・建設）、`home`（ハウスメーカー）、`plant`（プラント・EPC）、`re`（不動産）。

## データ
- `data/co/<id>.json`: 期間ごとの指標と出典（書類ID・提出日）。新しい書類の値で上書きされる
- `data/view/<id>.json`: 画面用（通期・期中の表、計算指標）
- `data/text/<id>.json`: 最新の年次報告書の本文抜粋（事業内容・経営方針・リスク・経営分析・サステナビリティ・研究開発）
- `data/insight/<id>.json`, `sector_<業種>.json`, `digest.json`: 特徴カード（Claude が開示本文から作成）
- `data/index.json`: 一覧・比較用の最新値
- `data/state.json`: 取得済み書類と確認済み日付
- `data/onto/`: オントロジー（`scripts/onto.py` が毎週の全業種更新の後に作る。通信なし）
  - `schema.json`: 辞書（もの・関係・指標・業種の細分類・事業の種類・テーマの定義と判定に使う言葉）
  - `index.json`: 全業種の会社ごとのつながりの要約（1社1行。つながり画面と質問欄が読む）、`co/<id>.json`: 会社ごとの詳細（根拠の文・セグメント・似ている会社）、`themes.json`: 逆引き
  - `data/u/seg/<id>.json`: 事業セグメントごとの売上・利益（`scripts/segments.py` が有報・10-K の XBRL から取る。全業種、建設業が先。読んだ書類は読み直さないので、時間切れでも次回は続きから。手動で一気に進めるときは「全業種データの更新」を step=segments、minutes=290 で実行）
  - `data/u/rel/<id>.json`: 関係会社（親会社・子会社・関連会社と議決権の割合）と大株主（上位10位）。`scripts/relations.py` が有報（米国は 10-K の Exhibit 21＝子会社の名前だけ）から取る。step=relations で手動実行、毎週は60分ずつ。上場会社どうしの突き合わせ（同じ国の会社名の完全一致）は onto.py
  - `graph/<業種>.jsonld`, `graph/schema.jsonld`: 同じ内容を JSON-LD（知識グラフの標準形式）で、東証33業種ごとに

## 注意
- 日本は2024年に四半期報告書が廃止されたため、期中データは半期（それ以前は四半期）。
- 主要な経営指標に営業利益が無い会社（IFRS 企業など）は、損益計算書から当期・前期分のみ取れる。書類が蓄積されると過去分も埋まる。
- 米国の第4四半期は「通期 − 第1〜3四半期」で計算している。
- FCF は「営業CF＋投資CF」。
