# テーマ横断カード（深掘りまとめ）

質問欄が「日本のゼネコンの海外事業は？」「ゼネコンの人手不足は？」のような業界をまたぐ問いに、
有価証券報告書・10-K の原文から読み取った数字・課題・引用で答えるためのカードです。
毎日 1 テーマずつ、定期タスクが下の「順番」から次のテーマを取って足していきます。

## 決まりごと

- 有料 API は使わない。Claude がスレッド（定期タスク）の中で `data/text/<会社ID>.json` を読んで手で書く（`"by": "hand"`）。
- 数字は原文（本文、または同じ書類の XBRL から作った `data/onto/co/`・`data/index.json`）にあるものだけ。無いものは書かず、`caveat` に「開示なし」と書く。
- 引用 `issues[].quote` は原文をそのまま切り出す（要約しない）。`python3 scripts/check_topics.py` が原文一致を確かめる。
- 文は「です・ます」でなくてよいが、固くしない。業界用語には一言説明を添える。
- 本文（mdna / risks / policy / sustainability）があるのは重点 38 社だけ（`ls data/text`）。

## カードの形

- `kind: "abroad"`: 「日本の〇〇の海外（米国）事業」。`index.json` の `match.region`（us / overseas）と `match.groups` で結びつく。会社ごとに `sales`・`profit`（億円）を書き、`peer`（現地の同業）があれば利益率を比べる。例 `jp-home-us.json`, `jp-gc-overseas.json`。
- `kind: "theme"`: 業界をまたぐテーマ。`match.words`（質問に出る言葉、`re:` で正規表現）と `match.groups`・`match.markets` で結びつく。売上・利益の形にならない数字は会社ごとの `facts: [{label, value, note}]` に書く。例 `jp-gc-labor.json`。
- 共通: `title, made, lead, caveat, issue_tags, companies[{id, name, biz, period, summary, issues[{tag, text, quote, sec}], actions[], subs[], src{desc, url}}], others[{id, name, text}], next[]`。見出しを変えたいときは `focus, money_title, issue_title, subs_title, act_title, doc_word`（米国の 10-K なら `"doc_word": "年次報告書（10-K）"`）。
- `index.json` の `cards` に 1 行足す。`companies` はカードの会社と一致させる。並び順が優先順（同じ言葉に複数のカードが当たるときは先のもの）。

## 確かめ方

1. `python3 scripts/check_topics.py` が OK
2. `python3 -m http.server` で配信し、Playwright で `answerQuestion("<想定の質問>", {}, {})` を呼んで、カードの答えが返ること・ほかの質問（例「人手不足に取り組む会社は？」）を横取りしていないことを見る

## 順番（上から 1 日 1 テーマ。できたら「済」に移す）

その日はまず、新しい有価証券報告書・10-K が入った会社（`data/text/<id>.json` の `doc` がカードの `src.url` の末尾と違う）があるか見る。あれば新しいテーマの代わりに、そのカードを読み直して更新する（1 日 1 枚）。

優先: 日米の建設・ハウスメーカー → プラント → 不動産は後回し。

1. `us-home-rate` 米国のホームビルダーの金利と値引き（DHI, LEN, PHM, NVR, TOL, KBH, MTH, MHO, DFH, CCS）。theme / groups home / markets us / 言葉: 金利, 値引き, インセンティブ, 住宅ローン, 買い控え, 粗利
2. `jp-plant-bigproject` 日本のプラント3社の大型案件と損失（日揮, 千代田化工, 東洋エンジ）。theme / groups plant / markets jp / 言葉: 損失, 赤字, 大型案件, 採算, 工事損失, 契約
3. `jp-home-domestic` 日本のハウスメーカーの国内住宅（着工減の中の戦略。積水ハウス, 大和ハウス, 住友林業, 飯田, オープンハウス, タマホーム）。theme / groups home / markets jp / 言葉: 着工, 国内住宅, 新築, 人口減少, 住宅需要, 戸建て
4. `us-gc-datacenter` 米国の建設・設備工事会社のデータセンター・電力需要（PWR, EME, FIX, MTZ, PRIM, DY）。theme / groups gc / markets us / 言葉: データセンター, 電力, 送電, ai需要, 受注残
5. `jp-gc-margin` 日本のゼネコンの採算（資材高・追加変更・受注時採算）。theme / groups gc / markets jp / 言葉: 採算, 資材, 工事損失, 追加変更, 利益率
6. `us-plant-epc` 米国のエンジニアリング会社の契約と損失（FLR, KBR, J, ACM）。theme / groups plant, gc / markets us / 言葉: 固定価格, 契約, 損失, 政府, 受注残
7. `jp-gc-dx` 日本のゼネコンの DX・ロボット・BIM。theme / groups gc / markets jp / 言葉: dx, デジタル, ロボット, 自動化, bim
8. `jp-home-decarb` 日本のハウスメーカーの脱炭素（ZEH・木造）。theme / groups home / markets jp / 言葉: 脱炭素, zeh, 省エネ, 環境, 木造
9. `jp-plant-transition` 日本のプラントのエネルギー転換（LNG・水素・アンモニア・SAF）。theme / groups plant / markets jp / 言葉: 水素, アンモニア, lng, 脱炭素, エネルギー転換, saf
10. `us-gc-labor` 米国の建設会社の人手不足と人件費。theme / groups gc / markets us / 言葉: 人手不足, 労働力, 職人, 人件費, labor
11. `jp-home-au` 日本のハウスメーカーの豪州事業。theme / groups home / markets jp / 言葉: 豪州, オーストラリア
12. `us-home-land` 米国のホームビルダーの土地の持ち方（オプション契約・アセットライト）。theme / groups home / markets us / 言葉: 土地, 用地, ロット, オプション
13. `jp-gc-realestate` 日本のゼネコンの不動産開発（後回しの不動産に近いので最後）。theme / groups gc / markets jp / 言葉: 不動産開発, 開発事業, 賃貸, 売却

順番が尽きたら、このリストに次のテーマを 3 つ足してから 1 つ作る（建設・住宅・プラントの範囲で。不動産はユーザーに聞いてから）。

## 済

- `jp-home-us` 日本のハウスメーカーの米国事業（2026-12-14）
- `jp-gc-overseas` 日本のゼネコンの海外事業（2026-12-14）
- `jp-gc-labor` 日本のゼネコンの人手不足と働き方（2026-12-14）
