# 企業の深掘り（中計・DX戦略）

会社ページの「中計・DX」タブと、質問欄の「〇〇の中計は？」「〇〇のDXは？」が使うデータです。
1社1ファイル `data/deep/<会社ID>.json`。毎朝の定期タスクが `queue.txt` の上から、まだファイルの無い会社を **1日3社** ずつ足していきます（ユーザー依頼 2026-12-16「全社に深掘りを。中計やDX戦略も取り込みたい。毎日数社ずつ、建設・ハウスから」）。

## 決まりごと

- 有料 API は使わない。Claude がスレッド（定期タスク）の中で資料を読んで手で書く（`"by": "hand"`）。
- 資料の探し方（上から順に）
  1. 有価証券報告書の「経営方針・対処すべき課題」: 重点38社は `data/text/<id>.json` の `sections.policy`、ほかは `data/u/text/<id>.json`。中計の**進捗表や投資計画の更新**が載っていることが多い（鹿島など）。
  2. 適時開示（TDnet）の PDF: WebSearch で「<社名> 中期経営計画」を探すと `https://www2.jpx.co.jp/disc/<証券コード>0/....pdf` が出る。WebFetch で読める。
  3. 会社の IR サイト（中計の説明資料、DX のページ・DXレポート・統合報告書）。WebFetch で読める（curl はこの環境から会社サイトに届かない）。
  4. 米国企業は中計の代わりに Investor Day の長期目標・決算説明の通期ガイダンス・10-K。
- WebFetch は小さいモデルが要約して返すので、**数字は「原文の表記のまま」と頼み、2つの資料で食い違えば書かない**。表の数字がグラフ画像の中にしか無い資料は読めないので、読めた分だけ書く。
- 実績は決算データ（`data/view/<id>.json` または `data/u/view/<id>.json` の `annual` の最新期）から。億円に丸め、`actual_when` に年度を書く。株式分割で EPS・配当性向がずれることがあるので、配当性向は決算短信の値を使う。
- 中計が無い会社は `plan` を省き、`no_plan` に「中期経営計画は公表していない（〇〇で確認）」のように書く。DX の記述が無ければ `dx` を省く。無理に埋めない。
- 文は固くしない。業界用語には一言説明を添える。引用ではなく要約で書く（長い原文の書き写しはしない）。

## 形

```
{ id, name, by: "hand", read: "YYYY-MM-DD",
  headline: "ひとことで（タブの一番上）",
  one_liner?: "重点38社以外の会社だけ。会社ページの見出しの説明文になる",
  pillars?: [{name, detail}],              // 重点38社以外の会社だけ。事業の柱（有報の事業の内容・セグメントから）
  plan?: { name, period, status, summary,
           targets: [{label, target, actual, actual_when, status, note}],   // status は「達成」「超過」「未達」「あと〇〇」など
           policies: [{title, detail}], invest: [{label, value, note}], returns,
           review?: {name, items: [{label, target, actual}]},              // 前の中計の振り返り
           src: [{label, url}] },
  no_plan?: "中計が無いときの説明",
  dx?: { name, summary, points: [{title, detail}], kpis: [{label, value, note}], src: [{label, url}] },
  takeaways: ["読みどころ 2〜3 個（目標と実績の差、計画が何に頼っているか、数字が無い点など）"],
  caveat: "読めなかったところ・注意" }
```

見本: `JP_1928.json`（中計1年目、前の中計の振り返りつき）、`JP_1812.json`（最終年度で目標超過、投資計画の更新）、`JP_1925.json`（次の中計が未発表）。

## 毎日の手順

1. `queue.txt` を上から見て、`data/deep/<id>.json` が無い会社を3社選ぶ（`#` 行は飛ばす）。
2. 各社について上の資料を読み、JSON を書く。重点38社以外は `one_liner` と `pillars` も書く。会社サイトにグループ会社一覧があり、手早く読めるなら `data/groupco/<id>.json`（形は `JP_1911.json`）も足してよい。
3. 前に作った会社で、新しい中計が発表された・中計の最終年度が終わったものがあれば、3社のうち1社分をその更新に充ててよい。
4. `python3 scripts/check_deep.py` が OK。`python3 -m http.server` で配信し、Playwright で `#co=<id>&t=plan` が開くこと、`answerQuestion("<社名>の中計は？", {}, {})` が中計で答えること、pageerror が無いことを見る。
5. コミットして PR（タイトルが「企業の深掘り」で始まる open PR があればそこに積む）。PR 本文の「追加した会社」に1行ずつ足す。

`queue.txt` は `python3 scripts/deep_queue.py` で作り直せる（会社が増えたとき）。順番: 1 日本のゼネコン・ハウスメーカー → 2 日本の残りの建設業 → 3 米国の建設業と重点38社の米国企業 → 4 残り全社を日米まとめて売上の大きい順。

## 済

- 2026-12-16: JP_1925 大和ハウス工業、JP_1928 積水ハウス、JP_1812 鹿島建設
- 2026-12-17: JP_1802 大林組、JP_1911 住友林業、JP_1801 大成建設
- 2026-12-18: JP_1803 清水建設、JP_1878 大東建託、JP_3291 飯田グループホールディングス
