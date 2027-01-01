"use strict";
// 質問欄の答えを、手元のデータ（決算指標・特徴カード・つながり）からブラウザの中で組み立てる。サーバーも AI も使わない。
// 質問の言葉は data/onto/vocab.json の辞書で「国・業種・会社・指標・話題」に読み替え、該当する会社を集計して
// 文章＋棒グラフ＋表で返す。app.js より後に読み込み、app.js の関数（getJSON, pct, moneyU, loadUni, loadOnto など）を使う。

let VOCAB = null, CO_KEYS = null, UMAP = null;
const SECT = {};
const loadVocab = async () => VOCAB ||= await getJSON("data/onto/vocab.json");
const loadSect = code => SECT[code] ||= getJSON(`data/u/sector/${code}.json`).then(d => Object.fromEntries((d?.companies || []).map(c => [c.id, c])));
const qn = s => String(s ?? "").toLowerCase().normalize("NFKC").replace(/[\s、。,.!?「」『』()（）・･\-ー―'"]/g, m => m === "ー" ? m : "")
  .replace(/ヴ([ァィェォ]?)/g, (m, x) => ({ "ァ": "バ", "ィ": "ビ", "ェ": "ベ", "ォ": "ボ" })[x] || "ブ" + x); // 「ヴェライゾン」も「ベライゾン」で引けるように
let NAMES_JA = null;
const loadNamesJa = async () => NAMES_JA ||= await getJSON("data/onto/names_ja.json") || { names: {} };
const GROUP_PAGE = { gc: "#ind=gc", home: "#ind=home", plant: "#ind=plant" };
const FMT = {
  pct: v => pct(v), signPct: v => signPct(v), yen: v => v == null ? "—" : Math.round(v / 1e4).toLocaleString("ja-JP") + "万円",
  age: v => v == null ? "—" : v.toFixed(1) + "歳", people: v => v == null ? "—" : Math.round(v).toLocaleString("ja-JP") + "人",
  x: v => v == null ? "—" : v.toFixed(2) + "倍",
  score: v => v == null ? "—" : Math.round(v) + "点",
};
// 金額は to（比べる通貨）に直して書く。to が無ければその会社の通貨のまま
const fmtM = (met, c, to) => { const v = val(met, c); return met.fmt === "money" ? (to ? moneyIn(v, c.currency, to) : moneyU(v, c.currency)) : FMT[met.fmt](v); };
// 文章用: 換算したときは元の金額も添える
const fmtMx = (met, c, to) => { const s = fmtM(met, c, to), v = val(met, c);
  return met.fmt === "money" && to && (c.currency || "USD") !== to && toYen(v, c.currency) != null ? `${s}（${moneyU(v, c.currency)}）` : s; };
const val = (met, c) => met.field === "margin" ? margin(c) : c[met.field] ?? null;
// 並べるときの値（金額は円にそろえる）
const sortVal = (met, c) => { const v = val(met, c); return v == null ? null : met.fmt === "money" ? toYen(v, c.currency) : v; };
const SIZE = { key: "size", label: "売上", field: "revenue", fmt: "money" };
const nm = c => { let n = short(c.name); for (let i = 0; i < 3; i++) n = n.replace(/[,\s]*(?:\/[A-Z]{2,}\/|Inc\.?|INC\.?|Corp\.?|CORP\.?|Corporation|CORPORATION|Ltd\.?|LTD\.?|Limited|LIMITED|Co\.|CO\.?|Company|COMPANY|plc|PLC|N\.V\.|S\.A\.|& ?$)\s*$/, "").trim(); return n || c.name; };
const coA = c => `<a href="#co=${c.id}"><i class="dot ${c.market}"></i>${esc(nm(c))}</a>`;
const coT = c => `${nm(c)}（${place(c)}）`;
const isBig = c => (yenSize(c) ?? 0) >= 1e10; // 売上100億円以上（業種の中央値と同じ足切り）
const periodName = c => !c.latest_interim_months ? "直近" : c.latest_interim_months === 3 ? "直近の四半期" : c.latest_interim_months === 6 ? "直近の半期" : `直近${c.latest_interim_months}か月`;
const mode = a => { const n = {}; a.forEach(x => n[x] = (n[x] || 0) + 1); return Object.entries(n).sort((x, y) => y[1] - x[1])[0]?.[0]; };

// ---------------------------------------------------------------- 会社名の索引
function buildCoKeys(U, V, N) {
  const words = new Set();
  const addW = ws => ws.forEach(w => w.startsWith("re:") || words.add(qn(w)));
  Object.values(V.markets).forEach(addW); Object.values(V.groups).forEach(g => addW(g.words)); Object.values(V.sectors).forEach(addW);
  V.metrics.forEach(m => addW(m.words)); Object.values(V.themes).forEach(addW); Object.values(V.business_types).forEach(addW); Object.values(V.company_topics || {}).forEach(addW);
  ["日本", "米国", "東京", "大阪", "中央", "全国", "第一", "日米", "世界", "海外", "国際"].forEach(w => words.add(w));
  const map = new Map(), full = new Set(), seen = new Set();
  const add = (id, k, isFull) => {
    if (!k || k.length < 2 || words.has(k)) return;
    if (/^[a-z0-9&]+$/.test(k) && k.length < 4) return;
    if (!isFull && /^[\u3040-\u309f]+$/.test(k) && k.length < 4) return; // 「あいホールディングス」→「あい」のような短いひらがなは誤爆するので使わない
    if (!map.has(k)) map.set(k, new Set()); map.get(k).add(id); if (isFull) full.add(k);
  };
  const all = [...INDEX.companies.map(c => [c.id, c.name, c.name_en]), ...U.companies.map(c => [c[0], c[1], c[2]])];
  for (const [id, name, en] of all) {
    if (seen.has(id)) continue; seen.add(id);
    const j = qn(name).replace(/株式会社|\(株\)|㈱/g, "");
    add(id, j, true);
    let s = j.replace(/グループホールディングス|ホールディングス|グループ|コーポレーション|hd$/g, "");
    add(id, s);
    for (let i = 0; i < 2; i++) { s = s.replace(/(工業|建設|組|製作所|商事|産業|本社)$/, ""); add(id, s); }
    if (en) {
      const e = en.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\b(inc|corp|corporation|co|ltd|limited|holdings?|group|company|plc|the|sa|ag|nv|kabushiki|kaisha|kk|new)\b/g, "").replace(/\s+/g, "");
      if (e.length >= 4) add(id, e);
      // 英語名の最初の語（VinFast Auto → vinfast）。2社以上に当たる語は下で捨てる
      const w1 = en.toLowerCase().match(/^[a-z][a-z0-9]{4,}/)?.[0];
      if (w1 && !/^(first|united|american|national|global|international|general|china|japan|north|south|western|eastern|pacific|atlantic|royal|great|world|digital|green|smart|super|power|energy|health|capital|trust|delta|alpha|alpha|apple|amazon)$/.test(w1) || w1 === "apple" || w1 === "amazon") add(id, w1);
    }
  }
  // カタカナだけ・英字だけの名前は、前後に同じ種類の文字が続くときは当てない（「フォレスター」の中の「レスター」。parseQuestion で判定）
  const strict = k => /^[\u30a0-\u30ff]+$|^[a-z0-9&]+$/.test(k);
  // 2社以上に当たる言葉（「三井」など）は、正式名でない限り使わない
  const keys = [...map].filter(([k, ids]) => ids.size === 1 || full.has(k)).map(([k, ids]) => [k, [...ids][0], strict(k), false]);
  // よく使う呼び名（トヨタ、アップルなど）と米国企業の日本語名（names_ja.json）
  Object.entries(V.aliases || {}).forEach(([k, id]) => { k = qn(k); keys.push([k, id, strict(k), true]); });
  Object.entries(N?.names || {}).forEach(([id, ws]) => ws.forEach(w => { const k = qn(w); if (k) keys.push([k, id, strict(k), true]); }));
  return keys;
}

// ---------------------------------------------------------------- カタカナの社名を音で英語名に当てる
// 辞書（names_ja.json）に無い米国企業のため。カタカナをローマ字にし、英語名も読みに近い綴りに直してから、
// 子音の並び（母音・長音を捨てる）を比べる。ぴったり1社だけ合うときに限って使う。
const isKana = c => !!c && /[ァ-ー]/.test(c);
const sameKind = (a, b) => !!a && !!b && (isKana(a) && isKana(b) || /[a-z0-9]/.test(a) && /[a-z0-9]/.test(b));
const KANA = (() => {
  const rows = { "": "アイウエオ", k: "カキクケコ", g: "ガギグゲゴ", s: "サシスセソ", z: "ザジズゼゾ", t: "タチツテト", d: "ダヂヅデド", n: "ナニヌネノ", h: "ハヒフヘホ",
    b: "バビブベボ", p: "パピプペポ", m: "マミムメモ", y: "ヤ_ユ_ヨ", r: "ラリルレロ", w: "ワ___ヲ" };
  const m = {};
  for (const [c, ks] of Object.entries(rows)) [...ks].forEach((k, i) => { if (k !== "_") m[k] = c + "aiueo"[i]; });
  Object.assign(m, { "シ": "shi", "チ": "chi", "ツ": "tsu", "フ": "fu", "ジ": "ji", "ヂ": "ji", "ヅ": "zu", "ン": "n", "ァ": "a", "ィ": "i", "ゥ": "u", "ェ": "e", "ォ": "o",
    "ャ": "ya", "ュ": "yu", "ョ": "yo", "ッ": "", "ー": "", "ヴ": "bu", "ヮ": "wa" });
  return m;
})();
const kanaRoma = w => [...w].map(c => KANA[c] ?? "").join("").replace(/([kgsztdnhbpmrfjc]h?)(?:i|u)y([aueo])/g, "$1$2").replace(/(sh|ch|j)i([aueo])/g, "$1$2").replace(/([fw])u([aieo])/g, "$1$2").replace(/u(w)/g, "$1");
// 読みに近い綴り。l→r、v→b、z→s、ch→t、j→g のように日本語の耳で区別しにくい音はまとめる。
// en=true は英語名側（母音の後の r は伸ばす音になる: Horton → ホートン）、false はカタカナ側（子音の後の添え母音 u/o を落とす: スターバックス → stabaks）
const sound = (s, en) => {
  s = s.toLowerCase().replace(/[^a-z]/g, "");
  if (en) s = s.replace(/^(kn|wr)/, m => m[1]).replace(/ph/g, "f").replace(/th/g, "s").replace(/ck/g, "k").replace(/qu/g, "kw").replace(/x/g, "ks")
    .replace(/dge/g, "j").replace(/g(?=[eiy])/g, "j").replace(/sch/g, "sk").replace(/ch/g, "tsh").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/gh/g, "").replace(/mb$/, "m")
    .replace(/([^aeiouy])e$/, "$1").replace(/([aeiouy])r(?=[^aeiouy]|$)/g, "$1").replace(/y/g, "i").replace(/w/g, "u");
  else s = s.replace(/([^aeiou])u(?=[^aeiouy]|$)/g, "$1").replace(/([td])o(?=[^aeiouy]|$)/g, "$1").replace(/(sh|ch|j)i(?=[^aeiouy]|$)/g, "$1").replace(/y/g, "i").replace(/w/g, "u");
  return s.replace(/sh/g, "s").replace(/ch/g, "t").replace(/ts/g, "t").replace(/[lr]+/g, "r").replace(/v/g, "b").replace(/z/g, "s").replace(/j/g, "g").replace(/([^aeiou])h/g, "$1")
    .replace(/(.)\1+/g, "$1");
};
const consKey = s => s.replace(/[aeiou]/g, "").replace(/(.)\1+/g, "$1");
const editDist = (a, b) => { let p = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) { const c = [i]; for (let j = 1; j <= b.length; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1])); p = c; } return p[b.length]; };
let KANA_IDX = null;
const KANA_SUFFIX = /(?:ホールディングス|グループ|コーポレーション|インク|カンパニー|ホームズ|ホーム|社)$/;
let STOP_KANA = new Set();
function katakanaGuess(t, kept, U, O) {
  if (!KANA_IDX) {
    KANA_IDX = new Map();
    // 候補は、売上がおよそ100億円以上か、建設・住宅・プラントの細分類に入る米国企業だけ（小さな会社の社名は普通の英単語と重なりやすい）
    const ok = new Set((O?.companies || []).filter(c => c.mk === "us" && (c.sub || (toYen(c.rev, c.cur) ?? 0) >= 1e10)).map(c => c.id));
    const put = (w, id) => { const k = consKey(w); if (k.length < 3) return; if (!KANA_IDX.has(k)) KANA_IDX.set(k, new Map()); KANA_IDX.get(k).set(w, (KANA_IDX.get(k).get(w) || new Set()).add(id)); };
    for (const [id, name, en] of U.companies) {
      if (!id.startsWith("US_") || !ok.has(id)) continue;
      const ws = String(en || name).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9 ]/g, " ")
        .replace(/\b(inc|corp|corporation|co|ltd|limited|holdings?|group|company|plc|the|sa|ag|nv|lp|llc|trust|new|de|homes?)\b/g, " ").trim().split(/\s+/).filter(Boolean);
      if (!ws.length) continue;
      put(sound(ws.join(""), true), id); // 社名まるごと（Inc. や Homes などは除く）。最初の1語だけで当てると普通の英単語と重なる
    }
  }
  const out = [];
  for (const m of t.matchAll(/[ァ-ー]{4,}/g)) {
    const i = m.index, n = m[0].length;
    if (kept.some(h => h.i < i + n && i < h.i + h.n) || STOP_KANA.has(m[0])) continue; // 一部でも別の言葉に読めたカタカナと、社名と重なる普通の言葉（names_ja.json の not_company）は触らない
    const w = sound(kanaRoma(m[0].replace(KANA_SUFFIX, ""))), ids = new Set();
    // 子音の並びが同じで、母音まで含めてもほぼ同じ英語名（読みが6文字以下は完全一致、11文字以下は1文字違い、それより長ければ2文字違いまで）
    const tol = w.length <= 6 ? 0 : w.length <= 11 ? 1 : 2;
    for (const [e, s] of KANA_IDX.get(consKey(w)) || []) if (editDist(w, e) <= tol) s.forEach(id => ids.add(id));
    if (ids.size === 1) out.push({ kind: "co", id: [...ids][0], i, n, guess: true });
  }
  return out;
}

// 戦略の問い（シナリオで試す画面へ案内する）
const SIM_WORDS = /進化|伸ばすには|伸ばせ|強化するには|成長させ|どうすれば|どうしたら|戦略|シナリオ|シミュレーション|買収したら|m&a|撤退|選択と集中|打ち手|てこ入れ|立て直/;

// ---------------------------------------------------------------- 質問を読み取る
// 名簿に無い会社（上場廃止・非上場・子会社）の名前。「住友電設」の「住友」だけを拾って別の会社（住友商事）で答えないよう、
// 会社名のすぐ後ろが「電設」「道路」のような会社名の続きで終わっていたら、その会社とは読まない
const CO_TAIL = /^[一-龠々ァ-ー]{0,10}?(?:電設|建設|工務店|道路|造船|製作所|製鉄|製鋼|電機|電工|電子|電線|通信|化学|化成|製薬|薬品|生命|損保|海上|火災|証券|信託|銀行|倉庫|運輸|物流|商船|商会|商事|物産|石油|ガス|鉱業|鉱山|金属|重機|機械|自動車|工業|産業|不動産|地所|興業|開発|食品|製粉|製紙|ソリューションズ|テクノロジーズ|システムズ|サービス|エンジニアリング|ホーム|ハウス|ハウジング|リース|フーズ|モーターズ)(?![一-龠々ァ-ー])/;
async function parseQuestion(q) {
  const [V, U, O, N, X] = await Promise.all([loadVocab(), loadUni(), loadOnto(), loadNamesJa(), loadUnl(), loadTw(), loadEu()]);
  if (!V || !U) return null;
  UMAP ||= Object.fromEntries(U.companies.map(c => [c[0], c]));
  if (!CO_KEYS) {
    CO_KEYS = buildCoKeys(U, V, N);
    // 非上場企業は正式名（法人の種類を除いた名前）だけで読む。上場企業の呼び名と同じなら上場企業を優先
    const has = new Set(CO_KEYS.map(k => k[0]));
    for (const c of X.rows) { UMAP[c.id] ||= [c.id, c.name, c.name_en || "", "非上場", c.sector]; const k = qn(c.name); if (k.length >= (c.kk ? 4 : 3) && !has.has(k)) has.add(k) && CO_KEYS.push([k, c.id, /^[\u30a0-\u30ff]+$|^[a-z0-9&]+$/.test(k), false]); }
  }
  // 台湾の会社。呼び名（ホンハイ）と「鴻海（ホンハイ）」はそのまま、漢字の社名は前後が文の切れ目のときだけ読む
  if (!CO_KEYS.tw) {
    CO_KEYS.tw = true; const has = new Set(CO_KEYS.map(k => k[0]));
    for (const c of TW.rows) { UMAP[c.id] ||= [c.id, c.name, c.en, c.code, c.sector];
      for (const w of [c.name, ...c.ja, c.zh]) { const k = qn(w); if (k.length >= 2 && !has.has(k)) has.add(k) && CO_KEYS.push([k, c.id, /^[\u30a0-\u30ff]+$|^[a-z0-9&]+$/.test(k), false]); } }
  }
  // 欧州の会社。日本語の呼び名と英語名で読む。ふつうの言葉と重なる名前（EU_WORD）は、質問に「欧州」か国名があるときだけ
  if (!CO_KEYS.eu) {
    CO_KEYS.eu = true; const has = new Set(CO_KEYS.map(k => k[0]));
    for (const c of EU.rows) { UMAP[c.id] ||= [c.id, c.name, c.en, euCtry(c), c.sector];
      for (const w of [c.name, ...c.ja, c.en]) { const k = qn(w); if (k.length >= (/^[a-z0-9&]+$/.test(k) ? 2 : 3) && !has.has(k)) has.add(k) && CO_KEYS.push([k, c.id, /^[\u30a0-\u30ff]+$|^[a-z0-9&]+$/.test(k), false]); } }
  }
  if (!STOP_KANA.size) STOP_KANA = new Set((N?.not_company || []).map(qn));
  const t = qn(q), hits = [];
  const scan = (kind, id, ws) => ws.forEach(w => {
    if (w.startsWith("re:")) { const re = new RegExp(w.slice(3), "gi"); let m; while ((m = re.exec(t))) { if (m[0]) hits.push({ kind, id, i: m.index, n: m[0].length }); else re.lastIndex++; } return; }
    const k = qn(w); if (!k) return;
    for (let i = t.indexOf(k); i >= 0; i = t.indexOf(k, i + 1)) hits.push({ kind, id, i, n: k.length });
  });
  Object.entries(V.markets).forEach(([k, ws]) => scan("mk", k, ws));
  Object.entries(V.groups).forEach(([k, g]) => scan("grp", k, [...g.words, ...(O?.subs?.[k] ? [O.subs[k]] : [])]));
  Object.entries(V.sectors).forEach(([k, ws]) => scan("sec", k, [...ws, U.sectors[k]]));
  V.metrics.forEach(m => scan("met", m.key, m.words));
  Object.entries(V.themes).forEach(([k, ws]) => scan("theme", k, [...ws, ...(O?.themes?.[k] ? [O.themes[k]] : [])]));
  Object.entries(V.business_types).forEach(([k, ws]) => scan("biz", k, ws));
  Object.entries(O?.business_types || {}).forEach(([k, l]) => scan("biz", k, [l]));
  Object.entries(V.company_topics || {}).forEach(([k, ws]) => scan("topic", k, ws));
  for (const [k, id, strict, alias] of CO_KEYS) { const kk = id.startsWith("JP_C") || isTw(id) || isEu(id); if (isEu(id) && (EU_WORD.has(k) || STOP_KANA.has(k)) && !EU_Q.test(q)) continue; if (isTw(id) && k.length < 3 && !TW_SHORT.has(k) && !/台湾|台灣/.test(q)) continue; // 決算公告の会社は数が多く、ふつうの言葉と同じ名前もあるので、名前のすぐ後ろが助詞か文の切れ目のときだけ会社名と読む
    for (let i = t.indexOf(k); i >= 0; i = t.indexOf(k, i + 1)) if (!kk || ((!i || /[がをにとはのや、,と]/.test(t[i - 1])) && /^($|[のはがをにとやっ、,?？])/.test(t.slice(i + k.length)))) hits.push({ kind: "co", id, i, n: k.length, strict, alias }); }
  // 長い言葉を優先し、重なる短い言葉は捨てる（「日米」の中の「米」、「住宅ローン」の中の「住宅」など）。同じ長さなら呼び名の辞書を優先
  hits.sort((a, b) => b.n - a.n || a.i - b.i || b.alias - a.alias);
  let kept = [], unknown = null; // unknown: 名簿に無い会社の名前
  for (let round = 0; round < 3; round++) {
    const used = []; kept = [];
    for (const h of hits) if (!h.out && !used.some(([s, e]) => h.i < e && s < h.i + h.n)) { used.push([h.i, h.i + h.n]); kept.push(h); }
    // カタカナ・英字の呼び名は、続きの文字が別の言葉に読めていないとき（「メタバース」「インストール」）は外して読み直す
    const bad = kept.filter(h => h.strict && !t.startsWith("グループ", h.i + h.n) && [h.i - 1, h.i + h.n].some(j => sameKind(t[j], t[j < h.i ? h.i : h.i + h.n - 1]) && !kept.some(o => o !== h && o.i <= j && j < o.i + o.n)));
    for (const h of kept) if (h.kind === "co" && !bad.includes(h)) {
      const e = h.i + h.n, tail = t.slice(e).match(CO_TAIL)?.[0];
      if (!tail || kept.some(o => o !== h && o.kind === "co" && o.i >= e && o.i < e + tail.length)) continue;
      unknown = t.slice(0, h.i).match(/[一-龠々ァ-ー]*$/)[0] + t.slice(h.i, e) + tail; bad.push(h);
    }
    if (!bad.length) break;
    bad.forEach(h => h.out = true);
  }
  kept.sort((a, b) => a.i - b.i);
  // 辞書に無い米国企業も、カタカナの読みが英語名と音で合えば拾う（「〇〇の売上」のように会社も業界も読めなかった質問だけ）
  if (!kept.some(h => ["co", "sec", "grp", "theme", "biz"].includes(h.kind))) for (const g of katakanaGuess(t, kept, U, O)) kept.push(g);
  kept.sort((a, b) => a.i - b.i);
  const of = kind => [...new Set(kept.filter(h => h.kind === kind).map(h => h.id))];
  const cos = of("co");
  // グラフから作った質問の「大林組（1802）」「Ford（F）」: かっこの中のコードはそのまま会社として読む
  for (const m of q.normalize("NFKC").matchAll(/\(([0-9A-Z][0-9A-Z.]{0,8})\)/g)) for (const id of ["JP_" + m[1], "US_" + m[1]]) if ((UMAP[id] || INDEX.companies.some(c => c.id === id)) && !cos.includes(id)) cos.push(id);
  // ティッカー（DHI など）と証券コード（1812 など）
  // 会社名として読んだ部分の中の英字（「KBホーム」の KB）はティッカーと見なさない
  const inCo = m => { const j = qn(q.slice(0, m.index)).length; return kept.some(h => h.kind === "co" && h.i <= j && j < h.i + h.n); };
  for (const m of q.matchAll(/(?<![A-Za-z])[A-Z]{2,5}(?![A-Za-z])/g)) if (!V.stop_tickers.includes(m[0]) && UMAP["US_" + m[0]] && !cos.includes("US_" + m[0]) && !inCo(m)) cos.push("US_" + m[0]);
  for (const m of q.normalize("NFKC").matchAll(/(?<![0-9])[0-9]{3}[0-9A-Z](?![0-9年期月日%万億円社人歳])/g)) if (UMAP["JP_" + m[0]] && !cos.includes("JP_" + m[0])) cos.push("JP_" + m[0]);
  const has = ws => ws.some(w => t.includes(qn(w)));
  const mk = of("mk"), mets = of("met").sort((a, b) => V.metrics.findIndex(m => m.key === a) - V.metrics.findIndex(m => m.key === b));
  return {
    q, V, U, O, cos, unknown, groups: of("grp"), sectors: of("sec"), themes: of("theme"), biz: of("biz"), topics: of("topic"),
    markets: mk.includes("both") || (mk.includes("jp") && mk.includes("us")) ? ["jp", "us"] : mk,
    both: mk.includes("both") || (mk.includes("jp") && mk.includes("us")),
    met: mets.map(k => V.metrics.find(m => m.key === k)),
    overview: has(V.overview_words), dx: has(V.dx_words), low: has(V.low_words), cmp: has(V.compare_words),
    all: has(V.all_words), why: has(V.why_words),
  };
}

// ---------------------------------------------------------------- 会社の数字を集める
async function rowsOf(ids) {
  const idx = Object.fromEntries(INDEX.companies.map(c => [c.id, c]));
  const need = [...new Set(ids.filter(id => !idx[id] && UMAP[id]).map(id => UMAP[id][4]))];
  const maps = await Promise.all(need.map(loadSect));
  const got = Object.assign({}, ...maps);
  return ids.map(id => idx[id] || got[id] || UNL?.byId[id] || TW?.byId[id] || EU?.byId[id]).filter(Boolean);
}
// 業種（つながりの細分類・東証33業種・重点38社・全社）の会社
async function scopeRows(sc, P) {
  const { V, O } = P;
  if (sc.kind === "group") {
    const g = V.groups[sc.id] || {}, ex = new Set(g.exclude || []);
    // 業種の中の一部（自動車メーカーなど）: 東証33業種の会社から、名簿（include）・米国の SIC・日本の会社まるごと（jp_all）で選ぶ
    if (g.sector) return Object.values(await loadSect(g.sector)).filter(c => !ex.has(c.id) && inGroup(g, c));
    const ids = new Set([...INDEX.companies.filter(c => c.sector === sc.id).map(c => c.id), ...(g.include || []),
      ...(O?.companies || []).filter(c => c.sub === sc.id && !ex.has(c.id)).map(c => c.id)]);
    return rowsOf([...ids]);
  }
  if (sc.kind === "sector") return Object.values(await loadSect(sc.id));
  if (sc.kind === "onto") return rowsOf((O?.companies || []).map(c => c.id));
  if (sc.kind === "all") return (await Promise.all(Object.keys(P.U.sectors).map(loadSect))).flatMap(Object.values);
  return INDEX.companies.slice();
}
const scopeLabel = (sc, P) => sc.kind === "group" ? (P.O?.subs?.[sc.id] || P.V.groups[sc.id]?.label) : sc.kind === "sector" ? P.U.sectors[sc.id]
  : sc.kind === "onto" ? "日米の上場企業" : sc.kind === "all" ? "全業種" : `重点${INDEX.companies.length}社（建設・住宅・プラント）`;
const scopeLink = sc => sc.kind === "group" ? (GROUP_PAGE[sc.id] || (VOCAB?.groups?.[sc.id]?.sector ? `#sec=${VOCAB.groups[sc.id].sector}` : `#rel=sub:${sc.id}`)) : sc.kind === "sector" ? `#sec=${sc.id}` : sc.kind === "onto" ? "#rel=" : sc.kind === "all" ? "#all" : "#list";
const isWide = sc => sc.kind === "sector" || sc.kind === "all" || sc.kind === "onto" || (sc.kind === "group" && !!VOCAB?.groups?.[sc.id]?.sector);
const inGroup = (g, c) => (g.include || []).includes(c.id) || (c.market === "us" ? !!c.sic && (g.sic || []).includes(String(c.sic)) : !!g.jp_all);

// ---------------------------------------------------------------- 部品（棒グラフ・表・おすすめの質問）
// グラフから次の質問を作る。会社は「大林組（1802）」のようにコードを添えて、名前が似た会社と取り違えないように
const coRef = c => c.market === "tw" || c.market === "eu" ? nm(c) : `${nm(c)}（${c.id.replace(/^(JP|US)_/, "")}）`;
const coQ = (c, met) => met ? `${coRef(c)}の${met.label}は同業と比べてどう？` : `${coRef(c)}の決算は？`;
const NEG_WORD = { growth: "減収", recent: "減収", cagr: "減収", margin: "赤字", net: "赤字", fcf: "マイナス" };
// グラフの中で目立つ点（突出した1位、マイナス、ほかから離れた外れ値、話題の会社）に印をつける
function spotsOf(items, { neg = "マイナス", low = false, full = false } = {}) {
  const r = items.filter(x => Number.isFinite(x.v));
  if (r.length < 3) return new Map();
  // 売上のような規模の数字は桁で散らばるので、対数で離れ具合を見る（2位が1位とほぼ同じなのに「外れ値」になるのを防ぐ）
  const lg = r.every(x => x.money && x.v > 0), V = x => lg ? Math.log10(x.v) : x.v;
  const vs = r.map(V), med = median(vs), mad = median(vs.map(v => Math.abs(v - med))) || 0;
  const tags = new Map(), add = (x, t, why) => tags.size < 4 && !tags.has(x) && tags.set(x, { t, why });
  const me = r.find(x => x.me);
  if (me) add(me, "この会社", "");
  const s = r.slice().sort((a, b) => V(b) - V(a)), [a, b] = low ? [s.at(-1), s.at(-2)] : [s[0], s[1]];
  const gap = Math.abs(V(a) - V(b)), far = gap > Math.max(mad * 2, lg ? Math.log10(1.5) : Math.abs(b.v) * 0.3);
  add(a, far ? "突出" : low ? "最も低い" : "1位", far ? "2位を大きく引き離しています" : "");
  r.filter(x => x.signed && x.v < 0).sort((x, y) => x.v - y.v).slice(0, 2).forEach(x => add(x, neg, ""));
  if (mad > 0 && !lg) r.filter(x => Math.abs(V(x) - med) > mad * 4).sort((x, y) => Math.abs(V(y) - med) - Math.abs(V(x) - med)).slice(0, 2)
    .forEach(x => add(x, "外れ値", V(x) > med ? "ほかより飛び抜けて高い" : "ほかより飛び抜けて低い"));
  if (full && !low && !r.some(x => x.signed && x.v < 0)) add(s.at(-1), "最も低い", "");
  return tags;
}
function qaBars(items, { cap, fmt, neg, low, full, spot = true }) {
  if (!items.length) return "";
  const vs = items.map(x => x.v), lo = Math.min(0, ...vs), hi = Math.max(0, ...vs), span = hi - lo || 1, zero = -lo / span * 100;
  const mks = new Set(items.map(x => x.c?.market || x.mk).filter(Boolean));
  const tags = spot ? spotsOf(items, { neg, low, full }) : new Map(), clickable = items.some(x => x.q);
  const dig = [...tags].filter(([x]) => x.q2 || x.q);
  // 金額のラベル（「約28兆901億円」など）が切れないように、いちばん長いラベルに合わせて右の列の幅を決める
  const vw = Math.max(5.2, ...items.map(x => [...fmt(x)].reduce((w, ch) => w + (ch.charCodeAt(0) < 256 ? 0.6 : 1), 0.4)));
  return `<div class="qa-bars" style="--vw:${vw.toFixed(1)}em"><p class="qa-cap">${esc(cap)}${mks.size > 1 ? ' <span class="qa-leg"><i class="dot jp"></i>日本 <i class="dot us"></i>米国</span>' : ""}${clickable ? '<span class="qa-hint">棒をクリックすると、そこを掘り下げる質問をします</span>' : ""}</p>
    ${items.map(x => { const w = Math.abs(x.v) / span * 100, l = x.v >= 0 ? zero : zero - w, lab = fmt(x), tg = tags.get(x);
      return `<div class="qb${x.me ? " me" : ""}${tg ? " hot" : ""}${x.q ? " go" : ""}"${x.q ? ` data-q="${esc(x.q)}" role="button" tabindex="0"` : ""} title="${esc((x.label || nm(x.c)) + " " + lab + (x.q ? "\nクリック: " + x.q : ""))}"><span class="qb-n">${tg ? `<em class="qb-tag">${esc(tg.t)}</em>` : ""}${x.c ? `<a href="#co=${x.c.id}"><i class="dot ${x.c.market}"></i>${esc(x.label || nm(x.c))}</a>` : esc(x.label)}</span>
        <span class="qb-t">${lo < 0 ? `<i class="qb-z" style="left:${zero}%"></i>` : ""}<i class="qb-b ${x.c?.market || x.mk || "x"}" style="left:${l}%;width:${Math.max(w, 0.6)}%"></i></span>
        <span class="qb-v ${x.signed ? cls(x.v) : ""}">${esc(lab)}</span></div>`; }).join("")}
    ${dig.length ? `<div class="qa-dig"><span class="lbl">グラフで目立つ点から次の質問へ</span>${dig.map(([x, tg]) =>
      `<button type="button" data-q="${esc(x.q2 || x.q)}"><em class="qb-tag">${esc(tg.t)}</em><b>${esc(x.label || nm(x.c))} ${esc(fmt(x))}</b>${tg.why ? `<small>${esc(tg.why)}</small>` : ""}<span>${esc(x.q2 || x.q)}</span></button>`).join("")}</div>` : ""}</div>`;
}
const qaTable = (rows, cols) => `<div class="tbl-wrap qa-tbl"><table><thead><tr>${cols.map(c => `<th${c.l ? ' class="l"' : ""}>${c.h}</th>`).join("")}</tr></thead>
  <tbody>${rows.map(r => `<tr>${cols.map(c => `<td${c.l ? ' class="l"' : ""}>${c.v(r)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const more = (href, label) => `<p class="qa-more"><a href="${href}">${esc(label)} →</a></p>`;
const MARGIN_NOTE = "利益率は税引前利益率（無ければ営業利益率）。米国は営業利益を出さない会社が多いため、日米とも税引前でそろえています。";
const marginNote = rows => rows.some(c => c.market === "us") ? MARGIN_NOTE : "利益率は税引前利益率（無ければ営業利益率）。";
const growthWord = g => g == null ? "" : g > 0.05 ? "大きく伸びています" : g > 0.01 ? "伸びています" : g > -0.01 ? "ほぼ横ばいです" : g > -0.05 ? "減っています" : "大きく減っています";

// ---------------------------------------------------------------- 回答: 業界の決算のまとめ
async function ansOverview(rows, label, mks, sc, P) {
  const wide = isWide(sc), out = [], heads = [];
  let shown = [];
  for (const m of mks) {
    let r = rows.filter(c => c.market === m && c.revenue != null);
    if (wide) r = r.filter(isBig);
    if (!r.length) continue;
    const g = median(r.map(c => c.rev_growth)), mg = median(r.map(margin)), rec = r.filter(c => c.latest_interim_yoy != null);
    const gr = median(rec.map(c => c.latest_interim_yoy)), up = r.filter(c => c.rev_growth > 0).length, dn = r.filter(c => c.rev_growth < 0).length;
    const ends = r.map(c => c.fy_end).filter(Boolean).sort(), big = r.slice().sort((a, b) => yenSize(b) - yenSize(a));
    const byM = r.filter(c => margin(c) != null && Math.abs(margin(c)) < 1).sort((a, b) => margin(b) - margin(a)), per = mode(rec.map(periodName)) || "直近";
    let head = `${mkt(m)}の${label}は、売上が前期比 ${signPct(g)}（中央値）と${growthWord(g)}`;
    if (gr != null) head += `。${per}は ${signPct(gr)}` + (gr < (g ?? 0) - 0.02 ? (gr < 0 ? (g > 0 ? " と減収に転じています" : " とさらに弱くなっています") : " と伸びが鈍っています")
      : gr > (g ?? 0) + 0.02 ? (gr > 0 ? (g < 0 ? " と持ち直しています" : " と伸びが加速しています") : " と減り方は小さくなっています") : " と同じ流れです");
    heads.push(head + `。利益率の中央値は ${pct(mg)} です。`);
    out.push(`**${mkt(m)}（${r.length}社、${ends.length ? `${ym(ends[0])}〜${ym(ends.at(-1))}期` : "直近"}の通期決算${wide ? "、売上100億円以上" : ""}）**`,
      `- 売上: 増収 ${up}社・減収 ${dn}社。最大は${coT(big[0])}の ${fmtMx(SIZE, big[0], m === "jp" ? "JPY" : "USD")}`,
      byM.length ? `- 利益率: 高いのは ${byM.slice(0, 2).map(c => `${nm(c)} ${pct(margin(c))}`).join("、")}、低いのは ${byM.slice(-2).reverse().map(c => `${nm(c)} ${pct(margin(c))}`).join("、")}` : "",
      rec.length ? `- ${per}の売上（前年同期比）: 中央値 ${signPct(gr)}、減収 ${rec.filter(c => c.latest_interim_yoy < 0).length}社／${rec.length}社` : "",
      `- ROE の中央値 ${pct(median(r.map(c => c.roe)))}、自己資本比率の中央値 ${pct(median(r.map(c => c.equity_ratio)))}`);
    shown.push(...big.slice(0, wide ? 12 : 20));
  }
  if (!out.length) return null;
  const card = sc.kind === "group" ? await getJSON(`data/insight/sector_${sc.id}.json`) : null;
  const a = [...heads, "", ...out, card && mks.length > 1 && card.headline ? `\n業界カードの見立て: **${card.headline}**` : "",
    P.why && card?.points ? card.points.map(p => `- ${p.title}: ${p.detail}`).join("\n") : ""].filter(x => x !== "").join("\n");
  const rec = shown.some(c => c.latest_interim_yoy != null);
  const gm = P.V.metrics.find(m => m.key === "growth");
  const html = qaBars(shown.filter(c => c.rev_growth != null).sort((a, b) => b.rev_growth - a.rev_growth).map(c => ({ c, v: c.rev_growth, signed: true, q: coQ(c, gm),
      q2: c.rev_growth < 0 ? `${coRef(c)}はなぜ減収？` : c.rev_growth > 0.15 ? `${coRef(c)}はなぜ伸びた？` : null })),
      { cap: "売上の前期比（通期）", fmt: x => signPct(x.v), neg: "減収" })
    + qaTable(shown, [{ h: "会社", l: 1, v: coA }, { h: "決算期", v: c => ym(c.fy_end) }, { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(shown)) },
      { h: "前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) },
      ...(rec ? [{ h: "直近の前年比", v: c => `<span class="${cls(c.latest_interim_yoy)}">${signPct(c.latest_interim_yoy)}</span>` }] : [])])
    + `<p class="qa-note">${marginNote(shown)}${fxNote(shown, cmpCur(shown))}「直近の前年比」は最新の四半期（日本は半期の会社が多い）の売上の前年同期比。</p>`
    + more(scopeLink(sc), `${label}をもっと詳しく見る`);
  return { a, html };
}

// ---------------------------------------------------------------- 回答: 指標で並べる
function ansRank(rows, label, mks, met, P, sc) {
  let note = "";
  if (met.jp_only && mks.includes("us")) {
    note = `米国の年次報告書（10-K）には${met.label}の開示がないため、日本の会社だけで並べました。`;
    mks = ["jp"];
  }
  // 利益率が ±100% を超えるのは売上の取り方が合っていない会社（米国の銀行の一部など）なので並べない
  let r = rows.filter(c => mks.includes(c.market) && sortVal(met, c) != null && !(met.key === "margin" && Math.abs(val(met, c)) > 1));
  if (isWide(sc) && met.fmt !== "money") r = r.filter(isBig);
  if (!r.length) return { a: `${label}では${met.label}のデータが見つかりませんでした。${note}` };
  const low = P.low, to = cmpCur(r);
  r.sort((a, b) => low ? sortVal(met, a) - sortVal(met, b) : sortVal(met, b) - sortVal(met, a));
  const signed = met.fmt === "signPct" || met.key === "margin" || met.key === "fcf";
  const meds = mks.map(m => { const v = median(r.filter(c => c.market === m).map(c => val(met, c))); return v == null ? "" : `${mkt(m)} ${met.fmt === "money" ? "" : FMT[met.fmt](v)}`; }).filter(s => s && !/ $/.test(s));
  const a = [`${mks.length > 1 ? "日米の" : mkt(mks[0]) + "の"}${label}で、${met.label}が${low ? "低い" : "高い"}順です（${r.length}社${isWide(sc) && met.fmt !== "money" ? "、売上100億円以上" : ""}）。`,
    ...r.slice(0, 5).map((c, i) => `${i + 1}. **${nm(c)}**（${place(c)}）${fmtMx(met, c, to)}`),
    meds.length && met.fmt !== "money" ? `中央値は ${meds.join("、")} です。` : "",
    note, met.fmt === "money" ? fxNote(r.slice(0, 12), to) : "",
    met.key === "margin" ? marginNote(r) : ""].filter(Boolean).join("\n");
  const top = r.slice(0, 12);
  const html = qaBars(top.map(c => ({ c, v: met.fmt === "money" ? sortVal(met, c) : val(met, c), money: met.fmt === "money", signed, q: coQ(c, met),
      q2: signed && val(met, c) < 0 ? `${coRef(c)}はなぜ${NEG_WORD[met.key] || "マイナス"}？` : null })),
      { cap: `${met.label}${low ? "（低い順）" : ""}${met.fmt === "money" ? `（${to === "JPY" ? "円" : "ドル"}換算）` : ""}`, fmt: x => fmtM(met, x.c, to), neg: NEG_WORD[met.key], low })
    + more(scopeLink(sc), `${label}の全社を見る`);
  return { a, html, chips: sc.kind === "focus" ? [`全業種で${met.label}が${low ? "低い" : "高い"}会社は？`] : [] };
}

// ---------------------------------------------------------------- 回答: 比べる（日本と米国／業界どうし）
const CMP_ROWS = [["社数", r => r.length, v => v + "社"], ["売上の前期比", r => median(r.map(c => c.rev_growth)), signPct], ["売上の3年平均の伸び", r => median(r.map(c => c.rev_cagr3)), signPct],
  ["利益率（税引前）", r => median(r.map(margin)), pct], ["ROE", r => median(r.map(c => c.roe)), pct], ["自己資本比率", r => median(r.map(c => c.equity_ratio)), pct],
  ["直近の売上の前年比", r => median(r.map(c => c.latest_interim_yoy)), signPct], ["平均年収", r => median(r.map(c => c.avg_salary)), FMT.yen]];
function ansCompare(sides, met, title) {
  sides = sides.filter(s => s.rows.length);
  if (sides.length < 2) return null;
  const key = met || { key: "margin", label: "利益率", field: "margin", fmt: "pct" };
  const lines = sides.map(s => { const v = median(s.rows.map(c => val(key, c))); return { s, v }; });
  const best = lines.filter(x => x.v != null).sort((a, b) => b.v - a.v)[0];
  const g = sides.map(s => ({ s, v: median(s.rows.map(c => c.rev_growth)) })).filter(x => x.v != null).sort((a, b) => b.v - a.v)[0];
  const a = [`${title}を、各社の直近の通期決算の中央値で比べました。`,
    ...lines.map(x => `- **${x.s.label}**（${x.s.rows.length}社）: ${key.label} ${key.fmt === "money" ? "" : FMT[key.fmt](x.v)}${key.key !== "growth" ? `、売上の前期比 ${signPct(median(x.s.rows.map(c => c.rev_growth)))}` : ""}`),
    best && key.fmt !== "money" ? `${key.label}は**${best.s.label}**が高く、売上の伸びは**${g?.s.label}**が上です。` : "",
    key.key === "margin" ? marginNote(sides.flatMap(s => s.rows)) : ""].filter(Boolean).join("\n");
  const rowsT = CMP_ROWS.map(([l, f, fm]) => ({ l, vs: sides.map(s => f(s.rows)), fm })).filter(x => x.vs.some(v => v != null && v !== 0 || x.l === "社数"));
  const all = sides.flatMap(s => s.rows).filter(c => val(key, c) != null && !(key.key === "margin" && Math.abs(val(key, c)) > 1)).sort((a, b) => sortVal(key, b) - sortVal(key, a)).slice(0, 12);
  const html = qaTable(rowsT, [{ h: "中央値", l: 1, v: x => esc(x.l) }, ...sides.map((s, i) => ({ h: esc(s.label), v: x => x.vs[i] == null ? "—" : esc(x.fm(x.vs[i])) }))])
    + (key.fmt === "money" ? "" : qaBars(all.map(c => ({ c, v: val(key, c), signed: key.fmt === "signPct", q: coQ(c, key) })), { cap: `${key.label}の上位`, fmt: x => fmtM(key, x.c), neg: NEG_WORD[key.key] }));
  return { a, html };
}

// ---------------------------------------------------------------- 回答: DX・取り組みテーマ・事業の種類
async function ansThemes(rows, label, P, sc) {
  const O = P.O;
  if (!O) return null;
  let r = rows.filter(c => O.byId[c.id]).map(c => ({ ...c, n: O.byId[c.id] }));
  if (!r.length) return { a: `${label}の会社は、年次報告書の「事業の内容」がまだ取れておらず、事業やテーマを整理できていません。会社ページの「出典」から原文をご確認ください。`,
    chips: ["AIに取り組む銀行は？", "DXに力を入れているゼネコンは？"] };
  if (P.biz.length) r = r.filter(c => P.biz.every(b => c.n.business.includes(b)));
  const scRel = sc.kind === "group" && O.subs[sc.id] ? ["sub:" + sc.id] : sc.kind === "sector" ? ["sec:" + sc.id] : [];
  const rel = [...P.themes.map(t => "theme:" + t), ...P.biz.map(b => "biz:" + b), ...scRel].join("+");
  const big = (a, b) => (yenSize(b) ?? 0) - (yenSize(a) ?? 0);
  const where = `${label}${P.markets.length === 1 ? `（${mkt(P.markets[0])}）` : ""}`;
  if (P.themes.length) {
    const hit = r.filter(c => P.themes.every(t => t in c.n.t)).sort(big);
    const tl = P.themes.map(t => O.themes[t]).join("・");
    // 根拠の文は会社ごとの詳細から
    const top = hit.slice(0, 4), det = await Promise.all(top.map(c => ontoDetail(c.id)));
    const q = top.map((c, i) => { const th = det[i]?.themes?.find(x => x.id === P.themes[0]); return `- **${nm(c)}**（${place(c)}）${th?.quote ? `「${th.quote.slice(0, 70)}${th.quote.length > 70 ? "…" : ""}」` : ""}`; });
    return { a: [`${where}${P.biz.length ? `で${P.biz.map(b => O.business_types[b]).join("・")}を営み、` : "で"}「${tl}」に触れている会社は ${hit.length.toLocaleString()}社です（年次報告書の原文に関連する言葉が出てくるかで判定）。`, ...q,
        hit.length > 4 ? `ほかに ${hit.slice(4, 10).map(nm).join("、")}${hit.length > 10 ? " など" : ""}。` : ""].filter(Boolean).join("\n"),
      html: qaTable(hit.slice(0, 15), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(O.sectors[c.n.s] || "") }, { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(hit.slice(0, 15))) },
        { h: "言及", v: c => (c.n.t[P.themes[0]] ?? "—") + "回" }])
        + more(`#rel=${rel}`, "つながりで一覧を見る") };
  }
  if (P.biz.length && P.met[0] && !P.dx) {
    // 「再生可能エネルギーで利益率が高い会社は？」: 事業の種類で絞ってから指標で並べる
    const bl = P.biz.map(b => O.business_types[b]).join("・");
    const res = ansRank(r, `${label === "日米の上場企業" ? "" : label + "のうち"}${bl}を営む会社`, P.markets.length ? P.markets : ["jp", "us"], P.met[0], P, { kind: "all" });
    return { ...res, html: (res.html || "") + more(`#rel=${rel}`, "つながりで一覧を見る") };
  }
  if (P.biz.length && !P.dx) {
    // 「半導体を作っている会社は？」のような事業の種類だけの質問: 営む会社を売上の大きい順に、業種の内訳も
    const hit = r.sort(big), bl = P.biz.map(b => O.business_types[b]).join("・");
    const main = hit.filter(c => P.biz.some(b => c.n.main_business.includes(b)));
    const secs = {}; hit.forEach(c => secs[c.n.s] = (secs[c.n.s] || 0) + 1);
    const ts = Object.entries(secs).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return { a: [`${where}で「${bl}」を営んでいる会社は ${hit.length.toLocaleString()}社、うち主力事業にしているのは ${main.length.toLocaleString()}社です。`,
        `売上が大きいのは ${hit.slice(0, 5).map(c => `${nm(c)}（${place(c)}）`).join("、")}。`,
        ts.length > 1 ? `業種の内訳は ${ts.map(([k, n]) => `${O.sectors[k]} ${n}社`).join("、")} など、業種をまたいでいます。` : ""].filter(Boolean).join("\n"),
      html: qaTable(hit.slice(0, 15), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(O.sectors[c.n.s] || "") }, { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(hit.slice(0, 15))) },
        { h: "利益率", v: c => pct(margin(c)) }, { h: "主力", v: c => P.biz.some(b => c.n.main_business.includes(b)) ? "主力" : "" }])
        + more(`#rel=${rel}`, "つながりで一覧を見る"),
      chips: [`${bl}で利益率が高い会社は？`, `${bl}でAIに取り組む会社は？`] };
  }
  // テーマの指定がない「DXは？」: どのテーマに触れる会社が多いか
  const cnt = {}; r.forEach(c => Object.keys(c.n.t).forEach(t => cnt[t] = (cnt[t] || 0) + 1));
  const ts = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (!ts.length) return null;
  const nt = c => Object.keys(c.n.t).length;
  const lead = r.slice().sort((a, b) => nt(b) - nt(a) || big(a, b)).slice(0, 5);
  const dx = r.filter(c => DIGEST[c.id]?.dx).sort(big).slice(0, 2);
  const a = [`${label}（${r.length.toLocaleString()}社）のDX・取り組みでは、${ts.slice(0, 3).map(([k, n]) => `「${O.themes[k]}」（${n.toLocaleString()}社）`).join("、")}に触れる会社が多くなっています。`,
    `取り組みの幅が広いのは ${lead.map(c => `${nm(c)}（${nt(c)}テーマ）`).join("、")} です。`,
    ...dx.map(c => `- **${nm(c)}**: ${DIGEST[c.id].dx}`)].join("\n");
  const pre = (P.markets.length === 1 ? mkt(P.markets[0]) + "の" : "") + (sc.kind === "onto" || sc.kind === "all" ? "" : label);
  const html = qaBars(ts.map(([k, n]) => ({ label: O.themes[k], v: n, q: `${pre}で「${O.themes[k]}」に取り組む会社は？` })), { cap: "テーマに触れている会社の数", fmt: x => x.v.toLocaleString() + "社", full: true })
    + `<p class="qa-chips">${ts.map(([k]) => `<a class="chip" href="#rel=${["theme:" + k, ...scRel].join("+")}">${esc(O.themes[k])}</a>`).join("")}</p>`
    + `<p class="qa-note">テーマは年次報告書の原文に決まった言葉が出てくるかで自動判定しています。言葉が出てくるだけで、力の入れ具合までは測れません。</p>`;
  return { a, html };
}

// ---------------------------------------------------------------- 回答: 会社
async function peersOf(c, P) {
  const g = INDEX.companies.find(x => x.id === c.id)?.sector || P.O?.byId?.[c.id]?.sub;
  // 自動車メーカーのように業種の一部をまとめた仲間がいれば、そちらと比べる（名簿の先にあるものほど狭い）
  const sg = Object.entries(P.V.groups).find(([, x]) => x.sector && x.sector === UMAP[c.id]?.[4] && !(x.exclude || []).includes(c.id) && inGroup(x, c))?.[0];
  if (sg && !g) return { label: scopeLabel({ kind: "group", id: sg }, P), rows: (await scopeRows({ kind: "group", id: sg }, P)).filter(isBig), link: scopeLink({ kind: "group", id: sg }) };
  if (g && P.V.groups[g]) return { label: scopeLabel({ kind: "group", id: g }, P), rows: await scopeRows({ kind: "group", id: g }, P), link: scopeLink({ kind: "group", id: g }) };
  const sec = UMAP[c.id]?.[4];
  return sec ? { label: P.U.sectors[sec], rows: Object.values(await loadSect(sec)).filter(isBig), link: `#sec=${sec}` } : null;
}
async function ansCompany(c, P) {
  const met = P.met[0], peers = await peersOf(c, P);
  const same = peers?.rows.filter(x => x.market === c.market) || [];
  const d = DIGEST[c.id];
  // 利益率が ±100% を超えるのは売上の取り方が合っていない会社（米国の銀行の一部など）なので順位・グラフから外す
  const okV = (m, x) => val(m, x) != null && !(m.key === "margin" && Math.abs(val(m, x)) > 1 && x.id !== c.id);
  const pos = (m, v = val(m, c)) => { const r = same.filter(x => okV(m, x)).sort((a, b) => sortVal(m, b) - sortVal(m, a));
    const i = r.findIndex(x => x.id === c.id); return i < 0 || r.length < 3 ? "" : `（${mkt(c.market)}の${peers.label} ${r.length}社中 ${i + 1}位、中央値 ${m.fmt === "money" ? moneyIn(median(r.map(x => sortVal(m, x))), "JPY", ["JPY", "USD"].includes(c.currency) ? c.currency : "JPY") : FMT[m.fmt](median(r.map(x => val(m, x))))}）`; };
  const M = k => P.V.metrics.find(m => m.key === k);
  const lines = [`**${c.name}**（${place(c)}${peers ? "・" + peers.label : ""}、${ym(c.fy_end)}期）${d?.one_liner ? "\n" + d.one_liner : ""}`];
  if (P.dx || P.themes.length) {
    const n = P.O?.byId?.[c.id];
    const ts = Object.keys(n?.t || {});
    lines.push(d?.dx ? `DX: ${d.dx}` : "", ts.length ? `年次報告書で触れている取り組み: ${ts.map(t => P.O.themes[t]).join("、")}` : "",
      !d?.dx && !ts.length ? "年次報告書の抜き出しの中に、DX・デジタルの取り組みの言葉は見つかりませんでした。会社ページの「つながり」「出典」で原文を確認できます。" : "");
  }
  if (met) {
    if (met.jp_only && c.market === "us") lines.push(`米国の年次報告書（10-K）には${met.label}の開示がありません。`);
    else if (c.kk && val(met, c) == null) lines.push(`${met.label}は、この会社の決算公告には載っていません（売上などの損益計算書を載せる義務があるのは、資本金5億円以上か負債200億円以上の大会社だけです）。`, kkLine(c));
    else lines.push(`- ${met.label}: **${fmtM(met, c)}**${pos(met)}`);
  }
  if ((!met || P.overview) && c.kk && c.revenue == null) lines.push(kkLine(c));
  else if (!met || P.overview) {
    lines.push(met?.key === "size" ? "" : `- 売上: ${fmtMx(SIZE, c, ["JPY", "USD"].includes(c.currency) ? null : "JPY")}（前期比 ${signPct(c.rev_growth)}）${pos(M("size"))}`,
      met?.key === "margin" ? "" : `- 利益率（税引前）: ${pct(margin(c))}${pos(M("margin"))}`, `- ROE ${pct(c.roe)}・自己資本比率 ${pct(c.equity_ratio)}`,
      c.latest_interim_yoy != null ? `- ${periodName(c)}（${ym(c.latest_interim_end)}まで）の売上: 前年同期比 ${signPct(c.latest_interim_yoy)}` : "",
      c.avg_salary ? `- 平均年収 ${FMT.yen(c.avg_salary)}（平均 ${FMT.age(c.avg_age)}）` : "");
  }
  if (P.why) lines.push("", ...whyLines(c, same, peers));
  const bm = met && !(met.jp_only && c.market === "us") ? met : M("margin");
  const r = same.filter(x => okV(bm, x)).sort((a, b) => sortVal(bm, b) - sortVal(bm, a));
  // 上位・この会社の前後・下位を並べる（グラフの「最も低い」「外れ値」が全体の中での印になるように）
  const at = r.findIndex(x => x.id === c.id);
  const top = r.length <= 12 ? r : [...new Set([...r.slice(0, 4), ...(at >= 0 ? r.slice(Math.max(0, at - 2), at + 3) : [c]), ...r.slice(-3)])];
  const html = (top.length > 2 ? qaBars(top.map(x => ({ c: x, v: bm.fmt === "money" ? sortVal(bm, x) : val(bm, x), money: bm.fmt === "money", me: x.id === c.id, signed: bm.fmt === "signPct" || bm.key === "margin",
      q: x.id === c.id ? null : coQ(x, bm), q2: x.id !== c.id ? null : `${coRef(c)}と${coRef(top.find(y => y.id !== c.id))}を比べて` })),
      { cap: `${mkt(c.market)}の${peers.label}の${bm.label}${r.length > top.length ? `（${r.length}社から上位・前後・下位）` : ""}`, fmt: x => fmtM(bm, x.c, bm.fmt === "money" ? cmpCur(top) : null), neg: NEG_WORD[bm.key], full: true }) : "") + more(`#co=${c.id}`, `${nm(c)}を詳しく見る`);
  return { a: lines.filter(Boolean).join("\n"), html };
}
// 「なぜ減収？」「なぜ伸びた？」: 決算の数字の動きから、業界の流れか会社固有か・一時的か続いているかを読み取る
function whyLines(c, same, peers) {
  const P = same.filter(x => x.id !== c.id && isBig(x)), pm = f => median(P.map(f)), out = [];
  const g = c.rev_growth, gm = pm(x => x.rev_growth), lab = peers ? `${mkt(c.market)}の${peers.label}` : "同業";
  out.push("**数字の動きから読み取れること**");
  if (g != null && gm != null) out.push(`- 売上の前期比 ${signPct(g)}、${lab}の中央値は ${signPct(gm)}。` + (g < 0 && gm < 0 ? (g < gm - 0.03 ? "業界全体も減収ですが、それ以上に減っています（業界の流れ＋会社の事情）。" : "業界全体が減収で、同じ流れの中にいます。")
    : g < 0 ? "業界は伸びているので、会社固有の事情（大型案件の端境期、事業の売却・縮小など）が大きそうです。"
    : g > gm + 0.05 ? (gm > 0 ? "業界も伸びていますが、それを大きく上回っています（会社固有の伸び）。" : "業界が伸び悩む中で伸びています（会社固有の伸び）。") : g < gm - 0.03 ? "業界より伸びが鈍く、会社固有の事情がありそうです。" : "業界の流れとほぼ同じです。"));
  if (c.rev_cagr3 != null && g != null) out.push(`- 3年平均の伸びは ${signPct(c.rev_cagr3)}。` + (g < 0 && c.rev_cagr3 > 0.02 ? "それまでは伸びていたので、今期の落ち込みは一時的な可能性があります。"
    : g < 0 && c.rev_cagr3 < 0 ? "数年続けて縮んでいる流れです。" : g > 0.1 && c.rev_cagr3 < g / 2 ? "今期だけ跳ねていて、買収や大型案件など一時的な要因の可能性があります。" : g > 0 && c.rev_cagr3 > 0.05 ? "数年続けて伸びています。" : ""));
  if (c.latest_interim_yoy != null && g != null) out.push(`- ${periodName(c)}（${ym(c.latest_interim_end)}まで）は前年同期比 ${signPct(c.latest_interim_yoy)}。` + (c.latest_interim_yoy > g + 0.03 ? (g < 0 ? "足元では持ち直しています。" : "足元では伸びがさらに加速しています。") : c.latest_interim_yoy < g - 0.03 ? (c.latest_interim_yoy < 0 ? "足元では減収になっています。" : "足元では伸びが鈍っています。") : "足元も同じ流れです。"));
  const m = margin(c), mm = pm(margin);
  if (m != null && mm != null) out.push(`- 利益率 ${pct(m)}（${lab}の中央値 ${pct(mm)}）。` + (m < 0 ? "赤字です。" : m < mm - 0.03 ? "利益面でも同業より弱めです。" : m > mm + 0.03 ? "利益面では同業より強いです。" : ""));
  out.push("数字の動きから言えることです。本当の理由は会社ページの「事業の内容」「出典」（決算短信・有価証券報告書の経営者による分析）でご確認ください。");
  return out;
}
function ansCompanies(cs, P) {
  const met = P.met[0] || P.V.metrics.find(m => m.key === "margin");
  const r = cs.filter(c => sortVal(met, c) != null).sort((a, b) => sortVal(met, b) - sortVal(met, a)), to = cmpCur(cs);
  const fm = c => fmtMx(met, c, met.fmt === "money" ? to : null);
  const bySize = cs.filter(c => yenSize(c) != null).sort((a, b) => yenSize(b) - yenSize(a)), yen = c => moneyIn(c.revenue, c.currency, "JPY");
  const sizeLine = !P.met.length && bySize.length >= 2 ? `売上（規模）は **${nm(bySize[0])}**（${yen(bySize[0])}）が${bySize.length === 2 ? `${nm(bySize[1])}（${yen(bySize[1])}）の **${(yenSize(bySize[0]) / yenSize(bySize[1])).toFixed(1)}倍**` : `最も大きく、${nm(bySize.at(-1))}（${yen(bySize.at(-1))}）が最も小さい`}です。` : "";
  const a = [`${cs.map(nm).join("・")}を比べました。`, sizeLine,
    r.length === 2 ? `${met.label}は **${nm(r[0])}**（${fm(r[0])}）が ${nm(r[1])}（${fm(r[1])}）より${met.key === "size" ? "大きい" : "高い"}です。`
      : r.length > 2 ? `${met.label}は **${nm(r[0])}**（${fm(r[0])}）が最も${met.key === "size" ? "大きく" : "高く"}、${nm(r.at(-1))}（${fm(r.at(-1))}）が最も${met.key === "size" ? "小さい" : "低い"}です。` : "",
    ...cs.filter(c => DIGEST[c.id]?.one_liner).map(c => `- **${nm(c)}**: ${DIGEST[c.id].one_liner}`)].filter(Boolean).join("\n");
  const html = qaTable(cs, [{ h: "会社", l: 1, v: coA }, { h: "決算期", v: c => ym(c.fy_end) }, { h: "売上", v: c => moneyCell(c.revenue, c.currency, to) },
    { h: "前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) }, { h: "ROE", v: c => pct(c.roe) },
    { h: "自己資本比率", v: c => pct(c.equity_ratio) }, ...(cs.some(c => c.avg_salary) ? [{ h: "平均年収", v: c => FMT.yen(c.avg_salary) }] : []),
    ...(P.met[0] && !["size", "growth", "margin", "roe", "equity", "salary"].includes(P.met[0].key) ? [{ h: esc(P.met[0].label), v: c => fmtM(P.met[0], c, to) }] : [])])
    + (met.fmt === "money" && cs.some(c => (c.currency || "USD") !== to) ? `<p class="qa-note">${fxNote(cs, to)}</p>` : "")
    // 指標の指定がなければ、利益率だけでなく売上（規模）の棒も出す
    + (!P.met.length && cs.filter(c => yenSize(c) != null).length > 1 ? qaBars(cs.filter(c => yenSize(c) != null).sort((a, b) => yenSize(b) - yenSize(a)).map(c => ({ c, v: yenSize(c), q: `${nm(c)}の売上の推移は？` })), { cap: "売上（規模、円に換算）", fmt: x => moneyIn(x.c.revenue, x.c.currency, "JPY"), spot: false }) : "")
    + (r.length > 1 && met.fmt !== "money" ? qaBars(r.map(c => ({ c, v: val(met, c), signed: met.fmt === "signPct", q: coQ(c, met) })), { cap: met.label, fmt: x => fmtM(met, x.c), neg: NEG_WORD[met.key] }) : "");
  return { a, html };
}

// ---------------------------------------------------------------- 回答: 会社についての質問（株主・グループ・事業別・推移など）
// 会社ページで「株主構成は？」のように主語を省いて聞かれたら、開いている会社のことと読む。
// 答えは手元のファイル（有報・10-K から取り出した大株主・関係会社・セグメント・決算の推移、手書きの特徴カード）から組み立てる。
const CO_FILES = {};
function coFiles(id) {
  const e = encodeURIComponent(id);
  return CO_FILES[id] ||= (async () => {
    const [view, ins, text, rel, seg, onto, gc, deep, hold] = await Promise.all([
      getJSON(`data/view/${e}.json`).then(v => v || getJSON(`data/u/view/${e}.json`)), getJSON(`data/insight/${e}.json`),
      getJSON(`data/text/${e}.json`).then(t => t || getJSON(`data/u/text/${e}.json`)), getJSON(`data/u/rel/${e}.json`), getJSON(`data/u/seg/${e}.json`),
      (await loadOnto())?.byId?.[id] ? ontoDetail(id) : null, getJSON(`data/groupco/${e}.json`), getJSON(`data/deep/${e}.json`), id.startsWith("US_") ? getJSON(`data/u/holders/${e}.json`) : null]);
    // 手で読んだ深掘りが無い会社は、有報から機械で抜き出した中計（簡易版）
    const uplan = deep ? null : await getJSON(`data/u/plan/${e}.json`);
    return { view, ins, text, rel, seg, onto, gc, deep, uplan, hold };
  })();
}
const srcNote = (url, label, filed) => url ? `<p class="qa-note">出典: <a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>${filed ? `（提出 ${esc(filed)}）` : ""}</p>` : "";
const docName = c => c.market === "jp" ? "有価証券報告書" : "10-K";
const filing = F => F.view?.sources?.find(s => /有価証券報告書|10-K/.test(s.desc || s.type || "")) || F.view?.sources?.[0] || null;
const filingNote = (c, F) => { const s = filing(F); return s ? srcNote(s.url, s.desc || docName(c), s.filed) : ""; };
const holderName = s => s.replace(/（常任代理人[^）]*）|\(常任代理人[^)]*\)/g, "").replace(/株式会社|㈱/g, "").trim();
const TOPIC_Q = {
  holders: n => `${n}の株主構成は？`, parent: n => `${n}の親会社は？`, group: n => `${n}の子会社・グループ会社は？`, segments: n => `${n}の事業別の売上と利益は？`,
  regions: n => `${n}の地域別の売上は？`, history: n => `${n}の売上の推移は？`, dividend: n => `${n}の配当は？`, valuation: n => `${n}の株価と時価総額は？`,
  business: n => `${n}はどんな会社？`, strategy: n => `${n}の今後の方針は？`, risks: n => `${n}のリスクは？`, peers: n => `${n}の競合はどこ？`,
  profile: n => `${n}の決算期と会計基準は？`, compare: n => `${n}の利益率は同業と比べてどう？`, dx: n => `${n}のDXは？`, links: n => `${n}のつながりは？`, tech: n => `${n}の重要技術と特許は？`,
};
const topicChips = (c, skip = []) => ["holders", "links", "segments", "history", "group", "peers", "business", "dividend", "strategy", "compare", "dx"]
  .filter(k => !skip.includes(k)).slice(0, 4).map(k => TOPIC_Q[k](nm(c)));

// 米国: 機関投資家の保有届出（Form 13F、data/u/holders/）。創業者や事業会社は載らないことを必ず添える
function tHoldersUs(c, h) {
  const n = nm(c), H = h.shareholders, top = H[0], sum = H.reduce((s, x) => s + x.ratio, 0), pt = x => `${x > 0 ? "+" : "−"}${(Math.abs(x) * 100).toFixed(1)}ポイント`;
  const lines = [`**${n}の大株主**（機関投資家の保有届出 Form 13F、${h.period}時点）`,
    `届け出た機関投資家の中では、**${usHolder(top.name)}** が ${pct(top.ratio)} で最も多く持っています。`,
    `- 上位${H.length}社の合計: ${pct(sum)}（届け出た機関投資家は${h.n.toLocaleString()}社、合わせて ${pct(h.total)}）`];
  if (h.acts?.length) lines.push(`- 物言う株主: ${h.acts.map(a => `**${a.label}** ${pct(a.ratio)}`).join("、")}`);
  if (h.moves?.length) lines.push(`- この3か月の大きな動き: ${h.moves.slice(0, 3).map(m => `${usHolder(m.name)} ${pct(m.before)} → ${pct(m.after)}（${pt(m.after - m.before)}）`).join("、")}`);
  lines.push("創業者・役員・事業会社の持ち株は、この届出には載りません。");
  return { a: lines.join("\n"), html: qaBars(H.map(x => ({ label: usHolder(x.name).slice(0, 26), v: x.ratio })), { cap: "機関投資家の大株主（発行済株式に対する割合）", fmt: x => pct(x.v), spot: false })
    + `<p class="qa-note">割合の分母は、時価総額÷株価で出した発行済株式数です。</p>` + srcNote(US_HOLD_SRC, "SEC Form 13F データセット", "") };
}
function tHolders(c, F) {
  const n = nm(c), L = F.onto?.links, ups = F.rel?.updates || [], H = L?.holders?.length && !ups.length ? L.holders : (F.rel?.shareholders || []);
  const src = L?.src?.url ? L.src : F.rel?.url ? F.rel : null;
  if (c.market === "us" && F.hold) return tHoldersUs(c, F.hold);
  if (!H.length) {
    if (c.market === "us") {
      const tk = c.id.replace(/^US_/, "");
      return { a: `**${n}の株主構成**\n米国の年次報告書（10-K）には、日本の有報のような「大株主の状況」の一覧がありません。5%以上を持つ株主は、株主総会の委任状説明書（DEF 14A）の「Security Ownership of Certain Beneficial Owners」や、大量保有の届出（Schedule 13D/13G）で開示されます。この会社は、機関投資家の届出（Form 13F）との突き合わせもできていないので、SEC の書類一覧からご確認ください。`,
        html: more(`https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(tk)}&type=DEF+14A&dateb=&owner=include&count=40`, `SEC で ${tk} の委任状説明書（DEF 14A）を開く`) };
    }
    if (c.kk) return { a: `**${n}の株主構成**\n官報の決算公告には株主が載らないため、分かりません。${c.parent ? `有報の子会社一覧では、**${c.parent}** のグループ会社として載っています。` : "上場企業などの有報の子会社一覧にも、同じ名前の会社は見つかりませんでした。"}`, html: filingNote(c, F) };
    return { a: `**${n}の株主構成**\n有価証券報告書の「大株主の状況」をうまく取り出せませんでした。原文の「株式等の状況」でご確認ください。`, html: filingNote(c, F) };
  }
  const sum = H.reduce((s, h) => s + (h.ratio || 0), 0), of = k => H.filter(h => h.kind === k), sumOf = k => of(k).reduce((s, h) => s + (h.ratio || 0), 0);
  const top = H[0], parent = L?.up?.find(x => x.rel === "parent"), rel = L?.up?.find(x => x.rel === "other_related");
  const big = H.find(h => h.kind !== "trust" && (h.ratio || 0) >= 0.2);
  const lines = [`**${n}の株主構成**（${docName(c)}の「大株主の状況」、上位${H.length}名）`];
  if (parent) lines.push(`**${short(parent.name)}の子会社**です（親会社の議決権 ${parent.vote != null ? parent.vote + "%" : pct(parent.ratio)}）。親会社が経営の大事なことを決められる株主構成です。${top.kind !== "trust" && !holderName(top.name).includes(short(parent.name).replace(/HD$/, "")) ? `名簿上の筆頭株主は ${holderName(top.name)}（${pct(top.ratio)}）で、親会社はこの会社などを通じて持っています。` : ""}`);
  else if ((top.ratio || 0) >= 0.5) lines.push(`筆頭株主の **${holderName(top.name)}** が ${pct(top.ratio)} を持ち、過半を握っています。`);
  else if (big) lines.push(`**${holderName(big.name)}** が ${pct(big.ratio)} を持つ大株主で、経営に大きな影響力があります${rel ? "（有報では「その他の関係会社」）" : ""}。`);
  else if (sumOf("trust") >= sum * 0.5) lines.push(`特定の親会社や支配的な株主はいません。上位には信託銀行の「信託口」などが並びます。信託口は年金や投資信託など国内外の機関投資家の持ち分をまとめて預かる名義なので、**機関投資家が中心の分散した株主構成**です。`);
  else lines.push(`筆頭株主は ${holderName(top.name)}（${pct(top.ratio)}）で、株は分散して持たれています。`);
  ups.forEach(u => lines.push(`有報のあとの変化も反映しています: ${holderName(u.name)} ${pct(u.before)} → ${pct(u.after)}（${u.date.replace(/-0?/, "年")}月、${u.src}）。`));
  lines.push(`- 上位${H.length}名の合計: ${pct(sum)}`);
  if (of("trust").length) lines.push(`- 信託口・証券会社などの名義（機関投資家の持ち分）: ${pct(sumOf("trust"))}（${of("trust").length}名）`);
  if (of("company").length) lines.push(`- 事業会社・金融機関: ${of("company").map(h => `${holderName(h.name)} ${pct(h.ratio)}`).join("、")}`);
  if (of("person").length) lines.push(`- 個人・持株会・財団など: ${of("person").map(h => `${holderName(h.name)} ${pct(h.ratio)}`).join("、")}`);
  const hold = (L?.down || []).filter(x => x.rel === "holding");
  if (hold.length) lines.push(`逆に${n}は、${hold.map(x => `${short(x.name)}（${pct(x.ratio)}）`).join("、")}の大株主でもあります。`);
  const html = qaBars(H.map(h => ({ label: holderName(h.name).slice(0, 26), v: h.ratio || 0, ...(h.id ? { c: { id: h.id, market: h.id.startsWith("US_") ? "us" : "jp", name: holderName(h.name) } } : {}) })),
    { cap: "大株主（発行済株式に対する持ち株の割合）", fmt: x => pct(x.v), spot: false })
    + `<p class="qa-note">「信託口」は投資家の名義で、信託銀行自身の持ち株ではありません。持ち株の割合は自己株式を除いた発行済株式に対する割合です。</p>`
    + (src ? srcNote(src.url, `${docName(c)}`, src.filed) : "");
  return { a: lines.join("\n"), html };
}

// 「主要な事業の内容」の欄。表の読み違いで数字（資本金など）が入っていることがあるので、文字の無いものは捨てる
const bizTxt = x => /[ぁ-んァ-ヶ一-龠a-zA-Z]/.test(x.business || "") ? x.business : "";
function tGroup(c, F, P, focus) {
  const n = nm(c), L = F.onto?.links;
  const RJ = { parent: "親会社", other_related: "その他の関係会社", subsidiary: "子会社", associate: "関連会社" };
  const down = L ? L.down.filter(x => x.rel !== "holding") : (F.rel?.affiliates || []).filter(a => !a.held_by).map(a => ({ rel: a.kind, name: a.name, vote: a.vote, business: a.business }));
  const up = L ? L.up : (F.rel?.affiliates || []).filter(a => a.held_by).map(a => ({ rel: "parent", name: a.name, vote: a.vote }));
  const nSub = L?.n_sub ?? down.filter(x => x.rel === "subsidiary").length, nAs = L?.n_assoc ?? down.filter(x => x.rel === "associate").length;
  const biz = F.text?.business || F.text?.sections?.business || "";
  const tot = biz.match(/連結子会社\s*([0-9,]+)\s*社/)?.[1], totA = biz.match(/(?:持分法適用(?:の)?関連会社|関連会社)\s*([0-9,]+)\s*社/)?.[1];
  const lines = [`**${n}の${focus === "parent" ? "親会社とグループ" : "グループ会社"}**`];
  if (up.length) lines.push(`- 親会社・関係の深い会社: ${up.map(x => `**${short(x.name)}**（${RJ[x.rel] || "親会社"}${x.vote != null ? `・議決権 ${x.vote}%` : ""}）`).join("、")}`);
  else if (c.market === "jp" && (L || F.rel)) lines.push(`- 有報の「関係会社の状況」に親会社の記載はありません（どこかのグループの子会社ではなく、独立した${c.unlisted ? "" : "上場"}会社です）。`);
  if (tot) lines.push(`- グループの規模: 連結子会社 ${tot}社${totA ? `・持分法適用関連会社 ${totA}社` : ""}（「事業の内容」から）`);
  if (F.gc?.items?.length) {
    const cnt = k => { const m = new Map(); F.gc.items.forEach(x => m.set(x[k], (m.get(x[k]) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1]); };
    lines.push(`- 会社サイトの「グループ会社一覧」: **${F.gc.items.length}社**（国・地域別: ${cnt("country").map(([k, v]) => `${k} ${v}`).join("、")}）`,
      `- 事業別: ${cnt("biz").map(([k, v]) => `${k} ${v}`).join("、")}`);
    if (F.gc.why_gap) lines.push(`- ${F.gc.why_gap}`);
  }
  if (!down.length && !up.length) {
    return { a: lines.concat(c.market === "us" ? "10-K の子会社一覧（Exhibit 21）を取り出せていません。" : "有報の「関係会社の状況」を取り出せていません。原文でご確認ください。").join("\n"), html: filingNote(c, F) };
  }
  if (c.market === "jp") lines.push(nSub || nAs ? `- 有報の「関係会社の状況」に載っている主な会社: 子会社 ${nSub}社・関連会社 ${nAs}社` : "- 有報の「関係会社の状況」に子会社・関連会社の記載はありません（子会社を持たない会社です）。");
  else lines.push(`- 10-K の子会社一覧（Exhibit 21）に載っている会社: ${nSub}社`);
  const listed = down.filter(x => x.id);
  if (listed.length) lines.push(`- 上場している子会社・関連会社: ${listed.map(x => `${short(x.name)}（${RJ[x.rel] || ""}${x.vote != null ? ` ${x.vote}%` : ""}）`).join("、")}`);
  // 日本は事業ごとの子会社の数（関係会社の「主要な事業の内容」から）
  if (c.market === "jp") {
    const cnt = {}; down.filter(x => x.rel === "subsidiary" && bizTxt(x)).forEach(x => { const k = x.business.replace(/\s+/g, "").slice(0, 24); cnt[k] = (cnt[k] || 0) + 1; });
    const tops = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 5);
    if (tops.length > 1) lines.push(`- 子会社の多い事業: ${tops.map(([k, v]) => `${k} ${v}社`).join("、")}`);
  }
  const rows = [...up.map(x => ({ ...x, up: 1 })), ...listed, ...down.filter(x => !x.id)].slice(0, 25);
  const html = qaTable(rows, [{ h: "会社", l: 1, v: x => x.id ? `<a href="#co=${x.id}">${esc(short(x.name))}</a>` : esc(x.name.replace(/（\s*）/g, "")) },
    { h: "関係", l: 1, v: x => RJ[x.rel] || esc(x.rel || "") }, ...(c.market === "jp" ? [{ h: "議決権", v: x => x.vote != null ? x.vote + "%" : "—" }] : []),
    { h: c.market === "jp" ? "主な事業" : "設立地など", l: 1, v: x => esc(bizTxt(x).slice(0, 40)) }])
    + (Math.max(down.length, nSub + nAs) + up.length > rows.length ? `<p class="qa-note">ほかに ${Math.max(down.length, nSub + nAs) + up.length - rows.length}社。全部の名前は下の出典（原文）にあります。</p>` : "")
    + (L?.src?.url ? srcNote(L.src.exhibit || L.src.url, c.market === "jp" ? "有価証券報告書「関係会社の状況」" : "10-K Exhibit 21", L.src.filed) : F.rel?.url ? srcNote(F.rel.url, docName(c), F.rel.filed) : "");
  return { a: lines.join("\n"), html };
}

function segOf(c, F) {
  const ok = it => it.filter(x => x.sales > 0);
  if (F.ins?.segments?.items?.length) return { ...F.ins.segments, items: ok(F.ins.segments.items), src: F.ins.doc_url, label: F.ins.doc_desc || docName(c) };
  const s = F.seg;
  if (s?.items?.length) {
    const cur = s.currency || c.currency || "USD", d = cur === "JPY" ? 1e8 : 1e6;
    return { unit: cur === "JPY" ? "億円" : cur === "USD" ? "百万ドル" : "百万" + cur, period: `${ym(s.period_end)}期`, profit_label: s.profit_label || "利益",
      items: ok(s.items.map(x => ({ name: x.name, sales: Math.round(x.sales / d), profit: x.profit == null ? null : Math.round(x.profit / d) }))), src: s.url, filed: s.filed, label: docName(c) };
  }
  const o = F.onto?.segments;
  if (o?.length) return { unit: o[0].unit, period: F.onto.segment_period, profit_label: "利益", items: ok(o.map(x => ({ name: x.name, sales: x.sales, profit: x.profit }))), src: F.onto.segment_src?.url, label: docName(c) };
  return null;
}
function tSegments(c, F) {
  const n = nm(c), sg = segOf(c, F);
  if (!sg?.items?.length) return { a: `**${n}の事業別の数字**\n事業ごと（セグメント別）の売上と利益は開示されていません。事業が1つだけの会社は、セグメント情報を省略できるためです。`, html: filingNote(c, F) };
  const it = sg.items, tot = it.reduce((s, x) => s + x.sales, 0), bySales = it.slice().sort((a, b) => b.sales - a.sales);
  const hasP = it.some(x => x.profit != null), byP = it.filter(x => x.profit != null).sort((a, b) => b.profit - a.profit);
  const ptot = byP.reduce((s, x) => s + Math.max(0, x.profit), 0), loss = byP.filter(x => x.profit < 0);
  const fmtN = v => v.toLocaleString("ja-JP") + sg.unit;
  const lines = [`**${n}の事業別の売上と${sg.profit_label}**（${sg.period}、${it.length}事業）`,
    `売上が最も大きいのは **${bySales[0].name}**（${fmtN(bySales[0].sales)}、全体の ${pct(bySales[0].sales / tot)}）です。`];
  if (hasP && byP.length) {
    lines.push(byP[0].name === bySales[0].name ? `${sg.profit_label}でも ${byP[0].name} が最大（${fmtN(byP[0].profit)}、黒字の事業の合計の ${pct(byP[0].profit / ptot)}）で、名実ともに稼ぎ頭です。`
      : `${sg.profit_label}が最も大きいのは **${byP[0].name}**（${fmtN(byP[0].profit)}、利益率 ${pct(byP[0].profit / byP[0].sales)}）。売上の大きさと稼ぎ頭が違います。`);
    const hm = byP.filter(x => x.sales >= tot * 0.03).sort((a, b) => b.profit / b.sales - a.profit / a.sales)[0];
    if (hm && hm !== byP[0]) lines.push(`利益率が最も高いのは ${hm.name}（${pct(hm.profit / hm.sales)}）です。`);
    if (loss.length) lines.push(`赤字の事業: ${loss.map(x => `${x.name}（${fmtN(x.profit)}）`).join("、")}`);
  }
  return { a: lines.join("\n"), html: segChart(sg, c.market) + (sg.src ? srcNote(sg.src, sg.label, sg.filed) : "") + `<p class="qa-note">事業ごとの売上はセグメント間の取引を含むことがあり、合計が全社の売上と一致しないことがあります。</p>` };
}

const REGION_RE = /国際|海外|米国|北米|南米|欧州|ヨーロッパ|アジア|中国|豪州|オセアニア|日本|国内|international|overseas|americas?|north america|europe|emea|asia|pacific|japan|china|united states|u\.s\.|domestic|canada|mexico|latin/i;
function tRegions(c, F) {
  const n = nm(c), rg = F.ins?.regions;
  if (rg?.items?.length) {
    const tot = rg.items.reduce((s, x) => s + x.value, 0), top = rg.items.slice().sort((a, b) => b.value - a.value);
    return { a: [`**${n}の${rg.title || "地域別の売上"}**`, `最も大きいのは **${top[0].name}**（${top[0].value.toLocaleString("ja-JP")}${rg.unit}、${pct(top[0].value / tot)}）です。`,
      ...top.slice(1, 4).map(x => `- ${x.name}: ${x.value.toLocaleString("ja-JP")}${rg.unit}（${pct(x.value / tot)}）${x.note ? " " + x.note : ""}`)].join("\n"),
      html: regionChart(rg, c.market) + (F.ins.doc_url ? srcNote(F.ins.doc_url, F.ins.doc_desc || docName(c)) : "") };
  }
  const sg = segOf(c, F), geo = sg?.items?.filter(x => REGION_RE.test(x.name)) || [];
  if (geo.length) {
    const tot = sg.items.reduce((s, x) => s + x.sales, 0);
    return { a: [`**${n}の地域別の売上**`, `地域ごとの売上の表はまだ集めていませんが、事業の区分（セグメント）に地域の名前がついたものがあります。`,
      ...geo.map(x => `- ${x.name}: ${x.sales.toLocaleString("ja-JP")}${sg.unit}（全体の ${pct(x.sales / tot)}）${x.profit != null ? `、${sg.profit_label} ${x.profit.toLocaleString("ja-JP")}${sg.unit}` : ""}`)].join("\n"),
      html: segChart(sg, c.market) + (sg.src ? srcNote(sg.src, sg.label, sg.filed) : "") };
  }
  return { a: `**${n}の地域別の売上**\n地域ごと（国内・海外など）の売上は、このサイトではまだ集めていません。${c.market === "jp" ? "有価証券報告書の「セグメント情報」の関連情報（地域ごとの情報）" : "10-K の注記（Segment / Geographic Information）"}に載っています。近い情報として、事業別の数字なら答えられます。`,
    html: filingNote(c, F), chips: [TOPIC_Q.segments(n)] };
}

// 推移: 聞かれた指標（無ければ売上と利益）を年ごとに
const HIST = { size: ["revenue", "売上", "m"], growth: ["revenue", "売上", "m"], recent: ["revenue", "売上", "m"], cagr: ["revenue", "売上", "m"],
  margin: [r => r.pretax_margin ?? r.op_margin, "利益率（税引前、無ければ営業）", "p"], net: ["net_income", "純利益", "m"], roe: ["roe", "ROE", "p"],
  equity: ["equity_ratio", "自己資本比率", "p"], salary: ["avg_salary", "平均年収", "yen"], employees: ["employees", "従業員数", "people"],
  fcf: ["fcf", "フリーキャッシュフロー", "m"], rnd: ["rnd", "研究開発費", "m"], gross: [r => r.gross_margin, "粗利率", "p"], age: ["avg_age", "平均年齢", "age"], female: ["female_mgr", "女性管理職比率", "p"] };
function tHistory(c, F, P) {
  const n = nm(c), v = F.view, cur = v?.currency || c.currency;
  const [f, label, kind] = HIST[P.met[0]?.key] || HIST.size, get = r => typeof f === "function" ? f(r) : r[f];
  const A = (v?.annual || []).filter(r => get(r) != null).slice(-10);
  const fm = x => x == null ? "—" : kind === "m" ? moneyU(x, cur) : kind === "p" ? pct(x) : FMT[kind](x);
  if (A.length < 2) return { a: `**${n}の${label}の推移**\n年ごとの${label}が${A.length ? "1年分" : ""}しか取れていません。`, html: filingNote(c, F) };
  const a0 = A[0], a1 = A.at(-1), y = (new Date(a1.end) - new Date(a0.end)) / 3.156e10, v0 = get(a0), v1 = get(a1);
  const peak = A.reduce((m, r) => get(r) > get(m) ? r : m, A[0]), prev = A.at(-2);
  const lines = [`**${n}の${label}の推移**（${ym(a0.end)}期〜${ym(a1.end)}期、${A.length}年分）`];
  if (kind === "p") lines.push(`${fm(v0)} → **${fm(v1)}**（${((v1 - v0) * 100).toFixed(1)}ポイント${v1 >= v0 ? "上昇" : "低下"}）。最も高かったのは ${ym(peak.end)}期の ${fm(get(peak))}。`);
  else {
    const cg = v0 > 0 && v1 > 0 && y >= 1 ? Math.pow(v1 / v0, 1 / y) - 1 : null;
    lines.push(`${fm(v0)} → **${fm(v1)}**${cg != null ? `（年平均 ${signPct(cg)}）` : ""}。${peak === a1 ? "直近の期が最も大きい値です。" : `最も大きかったのは ${ym(peak.end)}期の ${fm(get(peak))}。`}`);
  }
  lines.push(`直近の期は前の期と比べて ${kind === "p" ? `${Math.abs((v1 - get(prev)) * 100).toFixed(1)}ポイント${v1 >= get(prev) ? "上昇" : "低下"}` : signPct(get(prev) ? v1 / get(prev) - 1 : null)}。`);
  if (!P.met.length) {
    const mg = r => r.pretax_margin ?? r.op_margin, ms = A.filter(r => mg(r) != null);
    if (ms.length >= 2) lines.push(`利益率（税引前、無ければ営業）は ${pct(mg(ms[0]))} → ${pct(mg(ms.at(-1)))}。`);
  }
  const I = (v?.interim || []).at(-1);
  if (I && get(I) != null && kind === "m" && !["avg_salary", "employees"].includes(f)) lines.push(`途中の期（${ym(I.end)}まで${I.months}か月）は ${fm(get(I))}${c.latest_interim_yoy != null && f === "revenue" ? `（前年同期比 ${signPct(c.latest_interim_yoy)}）` : ""}。`);
  const bars = qaBars(A.map(r => ({ label: ym(r.end) + "期", v: get(r), signed: kind === "p" || (kind === "m" && A.some(x => get(x) < 0)), me: r === a1 })), { cap: `${label}の推移`, fmt: x => fm(x.v), spot: false });
  const tbl = P.met.length ? "" : qaTable(A.slice().reverse(), [{ h: "決算期", v: r => ym(r.end) }, { h: "売上", v: r => moneyU(r.revenue, cur) },
    { h: A.some(r => r.operating_income != null) ? "営業利益" : "税引前利益", v: r => moneyU(r.operating_income ?? r.pretax_income, cur) }, { h: "利益率", v: r => pct(r.pretax_margin ?? r.op_margin) },
    { h: "純利益", v: r => moneyU(r.net_income, cur) }, { h: "ROE", v: r => pct(r.roe) }]);
  return { a: lines.join("\n"), html: bars + tbl + more(`#co=${c.id}`, "会社ページの「数字の流れ」でグラフを見る") };
}

function tDividend(c, F) {
  const n = nm(c), v = F.view, cur = v?.currency || c.currency, A = (v?.annual || []).filter(r => r.dps != null).slice(-10);
  const lines = [`**${n}の配当**`];
  if (!A.length) lines.push("1株あたり配当の数字が取れていません（無配か、開示の形が合わないため）。");
  else {
    const a1 = A.at(-1), dp = x => cur === "JPY" ? x.toLocaleString("ja-JP", { maximumFractionDigits: 2 }) + "円" : "$" + x.toFixed(2);
    let up = 0; for (let i = A.length - 1; i > 0 && dpsOf(A[i]) > dpsOf(A[i - 1]); i--) up++;
    lines.push(`- 1株あたり配当: **${dp(dpsOf(a1))}**（${ym(a1.end)}期）${A.length > 1 ? `、前の期は ${dp(dpsOf(A.at(-2)))}` : ""}`);
    if (up >= 2) lines.push(`- ${up}期続けて増配しています。`);
    if (A.length > 2) lines.push(`- ${ym(A[0].end)}期の ${dp(dpsOf(A[0]))} から ${(dpsOf(a1) / dpsOf(A[0])).toFixed(1)}倍`);
    const po1 = payoutOf(a1);
    if (po1 != null) lines.push(`- 配当性向（利益のうち配当に回した割合、連結）: ${pct(po1)}`);
    const pr = PRICES?.p?.[c.id];
    if (pr && (c.market === "jp") === (cur === "JPY")) lines.push(`- 配当利回り（${priceWhen(pr[1], c.market, pr[2])}の株価 ${priceTxt(pr[0], cur)} で計算）: ${pct(dpsOf(a1) / pr[0])}`);
  }
  const fq = (F.ins?.faq || []).find(f => /配当|還元/.test(f.q));
  if (fq) lines.push("", `**${fq.q}**`, fq.a);
  const html = A.length > 1 ? qaBars(A.map(r => ({ label: ym(r.end) + "期", v: dpsOf(r), me: r === A.at(-1) })), { cap: "1株あたり配当の推移", fmt: x => cur === "JPY" ? x.v.toLocaleString("ja-JP") + "円" : "$" + x.v.toFixed(2), spot: false }) : "";
  return { a: lines.join("\n"), html: html + `<p class="qa-note">株式分割・併合があった会社は、1株配当を分割後の株数にそろえています（分割の倍率は純利益・1株利益・株式数から推定）。</p>` + filingNote(c, F) };
}

function tValuation(c, F) {
  const n = nm(c), v = F.view, x = v ? valuation(v, PRICES) : null;
  if (c.unlisted) return { a: `**${n}の値段の目安**\n上場していないため、株価と時価総額はありません。${c.est_cap != null ? `純資産 ${moneyU(c.equity, "JPY")} に、同じ業種の上場企業のPBR中央値（${c.est_pbr.toFixed(2)}倍）を掛けた推定額は **${moneyU(c.est_cap, "JPY")}** です。` : `${c.no_price}。`}`, html: c.est_cap != null ? more(`#ma=${c.id}`, "M&A の画面で見る") : "" };
  if (!x) return { a: `**${n}の株価**\n株価のデータがまだありません。`, html: "" };
  const eq = [...(v.annual || [])].reverse().find(r => r.equity != null)?.equity;
  const lines = [`**${n}の株価と時価総額**（${priceWhen(x.date, c.market, x.how)}${c.market === "jp" ? "" : "時点"}）`, `- 株価: **${priceTxt(x.price, x.cur)}**`];
  if (x.cap != null) lines.push(`- 時価総額（概算）: **${capTxt(x.cap, x.cur)}**`);
  if (x.per != null) lines.push(`- PER（株価 ÷ 直近の通期の1株利益）: ${x.per.toFixed(1)}倍`);
  if (x.cap != null && eq > 0 && v.currency === x.cur) lines.push(`- PBR（時価総額 ÷ 純資産）: ${(x.cap / eq).toFixed(2)}倍${x.cap / eq < 1 ? "（1倍を下回り、解散価値より低く評価されています）" : ""}`);
  if (x.mismatch) lines.push("1株利益と株式数の開示がかみ合わないため、PER と時価総額は出していません。");
  return { a: lines.join("\n"), html: `<p class="qa-note">時価総額は 株価 × 株式数の概算です（日本の会社は、会社が持つ自社の株を除いています）。${PRICES?.source?.[c.market] ? `株価は${esc(PRICES.source[c.market])}で、今の株価とは違います。` : ""}投資の判断にはお使いにならないでください。</p>` };
}

function tBusiness(c, F, P) {
  const n = nm(c), I = F.ins, O = P.O, lines = [`**${n}はどんな会社？**（${place(c)}・${F.view?.sector_name || ""}）`];
  if (I?.one_liner) lines.push(I.one_liner);
  if (I?.business) lines.push(I.business.summary, ...I.business.pillars.map(p => `- **${p.name}**: ${p.detail}`));
  else {
    const b = F.text?.business || F.text?.sections?.business || "";
    if (b) lines.push(`${docName(c)}の「${c.market === "jp" ? "事業の内容" : "Business"}」より${c.market === "us" ? "（英語の原文）" : ""}:`, `「${b.slice(0, 260)}${b.length > 260 ? "…" : ""}」`);
    const bt = F.onto?.business_ev?.map(x => O?.business_types?.[x.id]).filter(Boolean);
    if (bt?.length) lines.push(`- 営んでいる事業（原文の言葉から判定）: ${bt.join("、")}`);
    const sg = segOf(c, F);
    if (sg?.items?.length > 1) { const tot = sg.items.reduce((s, x) => s + x.sales, 0); lines.push(`- 事業別の売上: ${sg.items.slice().sort((a, b) => b.sales - a.sales).slice(0, 4).map(x => `${x.name} ${pct(x.sales / tot)}`).join("、")}`); }
  }
  lines.push(c.kk && c.revenue == null ? kkLine(c) : `- 売上 ${moneyU(c.revenue, c.currency)}（前期比 ${signPct(c.rev_growth)}）・利益率 ${pct(margin(c))}・ROE ${pct(c.roe)}${c.employees ? `・従業員 ${FMT.people(c.employees)}` : ""}`);
  return { a: lines.filter(Boolean).join("\n"), html: (F.text?.url ? srcNote(F.text.url, F.text.desc || docName(c), F.text.filed) : filingNote(c, F)) };
}

// data/deep/<id>.json（会社サイト・適時開示から手で読み取った中計）で答える
function planAnswer(c, F) {
  const n = nm(c), P = F.deep?.plan;
  const lines = [`**${n}の中期経営計画**`, P.name, `期間: ${P.period || "—"}${P.status ? "（" + P.status + "）" : ""}`, P.summary];
  if (P.targets?.length) lines.push("", "**目標と今の実績**", ...P.targets.map(t => `- ${t.label}: 目標 ${t.target}${t.actual ? ` → 実績 ${t.actual}（${t.actual_when}）` : ""}${t.status ? `【${t.status}】` : ""}`));
  if (P.policies?.length) lines.push("", "**重点施策**: " + P.policies.map(p => p.title).join("、"));
  if (F.deep.takeaways?.length) lines.push("", "**読みどころ**", ...F.deep.takeaways.map(t => `- ${t}`));
  const html = `<p class="qa-chips"><a class="chip" href="#co=${encodeURIComponent(c.id)}&t=plan">中計・DXタブで詳しく</a></p>`
    + `<p class="qa-note">出典: ${(P.src || []).map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a>`).join("、")}（${esc(F.deep.read || "")} に読み取り）</p>`;
  return { a: lines.filter(x => x != null).join("\n"), html, chips: [`${n}のDXは？`, `${n}の利益率は同業と比べてどう？`] };
}

// data/u/plan/<id>.json（有報からプログラムで抜き出した中計の数値目標）で答える
function autoPlanAnswer(c, F) {
  const n = nm(c), P = F.uplan;
  const lines = [`**${n}の中期経営計画（有報から自動で抜き出し）**`];
  if (P.name || P.period) lines.push(`${P.name || "中期経営計画"}${P.period ? `（${P.period}）` : ""}`);
  lines.push("", "**目標と今の実績**", ...P.targets.map(x => { const a = planVsActual(x, F.view);
    return `- ${x.label}${x.when ? `（${x.when}）` : ""}: 目標 ${planTarget(x)}${a ? ` → 実績 ${a.actual}（${a.when}）【${a.st}】` : ""}`; }));
  lines.push("", "プログラムで抜き出した簡易版なので、表の列の取り違えなどがあり得ます。");
  const html = `<p class="qa-chips"><a class="chip" href="#co=${encodeURIComponent(c.id)}&t=plan">中計・DXタブで元の文を見る</a></p>` + srcNote(P.url, P.desc || "有価証券報告書", P.filed);
  return { a: lines.join("\n"), html, chips: [`${n}のDXは？`, `${n}の利益率は同業と比べてどう？`] };
}

function tStrategy(c, F) {
  const n = nm(c), I = F.ins, sim = more(`#sim=${c.id}`, `${n}の打ち手をシナリオで試す`);
  if (F.deep?.plan) { const r = planAnswer(c, F); r.html = sim + r.html; return r; }
  if (F.deep?.no_plan) return { a: [`**${n}の中期経営計画**`, F.deep.no_plan, F.deep.headline, ...(F.deep.takeaways?.length ? ["", "**読みどころ**", ...F.deep.takeaways.map(t => `- ${t}`)] : [])].filter(x => x != null).join("\n"),
    html: sim + `<p class="qa-chips"><a class="chip" href="#co=${encodeURIComponent(c.id)}&t=plan">中計・DXタブで詳しく</a></p>`, chips: [`${n}の利益率は同業と比べてどう？`] };
  if (F.uplan?.targets?.length && F.view) { const r = autoPlanAnswer(c, F); r.html = sim + r.html; return r; }
  if (I?.strategy) return { a: [`**${n}の今後の方針と課題**`, I.strategy.summary, ...I.strategy.points.map(p => `- **${p.title}**: ${p.detail}`)].join("\n"), html: sim + (I.doc_url ? srcNote(I.doc_url, I.doc_desc || docName(c)) : "") };
  const t = F.text?.sections?.policy;
  if (t) return { a: `**${n}の今後の方針と課題**\n有報の「経営方針・対処すべき課題」の冒頭（原文）:\n「${t.slice(0, 400)}…」`, html: sim + (F.text.source ? srcNote(F.text.source, F.text.desc) : "") };
  const dx = F.text?.dx?.slice(0, 2) || [];
  return { a: [`**${n}の今後の方針と課題**`, `この会社は、経営方針や中期経営計画の文章をまだ取り込んでいません（決算の数字・事業の内容・DX に触れた文だけを集めています）。${docName(c)}の${c.market === "jp" ? "「経営方針、経営環境及び対処すべき課題等」" : "「Item 7. MD&A」"}に書かれています。`,
    ...(dx.length ? ["年次報告書で DX・デジタルに触れた文:", ...dx.map(s => `- 「${s.slice(0, 120)}${s.length > 120 ? "…" : ""}」`)] : [])].join("\n"), html: sim + filingNote(c, F) };
}

function tRisks(c, F) {
  const n = nm(c);
  if (F.ins?.risks?.length) return { a: [`**${n}の主なリスク**`, ...F.ins.risks.map(p => `- **${p.title}**: ${p.detail}`)].join("\n"), html: F.ins.doc_url ? srcNote(F.ins.doc_url, F.ins.doc_desc || docName(c)) : "" };
  const t = F.text?.sections?.risks;
  if (t) return { a: `**${n}の主なリスク**\n「事業等のリスク」の冒頭（原文）:\n「${t.slice(0, 400)}…」`, html: F.text.source ? srcNote(F.text.source, F.text.desc) : "" };
  const lines = [`**${n}のリスク（数字から見えること）**`, `「事業等のリスク」の文章はまだ取り込んでいないので、決算の数字から目につく点を挙げます。`];
  if (margin(c) != null && margin(c) < 0) lines.push(`- 直近の期は赤字です（利益率 ${pct(margin(c))}）。`);
  if (c.rev_growth != null && c.rev_growth < -0.05) lines.push(`- 売上が前期より ${signPct(c.rev_growth)} 減っています。`);
  if (c.equity_ratio != null && c.equity_ratio < 0.2) lines.push(`- 自己資本比率が ${pct(c.equity_ratio)} と低く、借入への依存が大きめです。`);
  const sg = segOf(c, F); if (sg?.items?.length) { const tot = sg.items.reduce((s, x) => s + x.sales, 0), t0 = sg.items.slice().sort((a, b) => b.sales - a.sales)[0]; if (t0.sales / tot > 0.7) lines.push(`- 売上の ${pct(t0.sales / tot)} を ${t0.name} に頼っています（事業の集中）。`); }
  if (lines.length === 2) lines.push("- 数字の上では、赤字・大きな減収・低い自己資本比率といった目立つ点はありません。");
  return { a: lines.join("\n"), html: filingNote(c, F) };
}

async function tPeers(c, F, P) {
  const n = nm(c), sim = F.onto?.similar || [];
  let ids = sim.filter(x => !x.cross).slice(0, 5).map(x => x.id), cross = sim.filter(x => x.cross).slice(0, 3);
  if (!ids.length) { const pr = await peersOf(c, P); const r = [...(pr?.rows || []), ...(c.unlisted ? [c] : [])].filter(x => x.market === c.market && yenSize(x) != null).sort((a, b) => yenSize(b) - yenSize(a)); const i = r.findIndex(x => x.id === c.id); ids = r.slice(Math.max(0, i - 3), i + 4).filter(x => x.id !== c.id).slice(0, 5).map(x => x.id); }
  if (!ids.length) return { a: `**${n}の競合**\n同じ業種の会社が見つかりませんでした。`, html: "" };
  const cs = await rowsOf([c.id, ...ids]), r = ansCompanies(cs, P);
  const lines = [`**${n}に近い会社**（同じ業種で、売上の規模・利益率・ROE・伸び・事業の種類が近い順）`, cs.slice(1).map(x => `**${nm(x)}**`).join("、"),
    cross.length ? `${c.market === "jp" ? "米国" : "日本"}で近い会社: ${cross.map(x => nm(x)).join("、")}` : "", "", r.a.split("\n").slice(1).join("\n")];
  return { a: lines.filter(x => x != null).join("\n"), html: r.html + more(`#co=${c.id}`, "会社ページの「同じ業種の中での位置」を見る") };
}

// 決算公告に売上が無い会社の、分かっている数字
const kkLine = c => `- 総資産 ${moneyU(c.total_assets, "JPY")}・純資産 ${moneyU(c.equity, "JPY")}・純利益 ${moneyU(c.net_income, "JPY")}・自己資本比率 ${pct(c.equity_ratio)}（${ym(c.fy_end)}期の決算公告）${c.employees ? `・従業員 ${FMT.people(c.employees)}` : ""}`;

function tProfile(c, F) {
  const v = F.view || {}, n = nm(c), s = filing(F);
  const fy = (c.fy_end || v.annual?.at(-1)?.end || "").slice(5, 7);
  return { a: [`**${n}の基本情報**`, c.unlisted ? `- 日本の非上場企業（${c.kk ? `官報の決算公告から。法人番号 ${v.corp}` : `有価証券報告書を提出。EDINETコード ${v.edinet}`}）${v.place ? `・${v.place}` : ""}` : `- ${c.market === "jp" ? "証券コード" : "ティッカー"}: ${v.code || c.id.replace(/^(JP|US)_/, "")}（${place(c)}）`, `- 業種: ${v.sector_name || ""}${c.kk && c.sector ? "（会社名などからの推定）" : ""}`, c.kk && v.about ? `- 事業: ${v.about.split("\n")[0]}` : "", c.kk && v.since ? `- 設立: ${v.since}` : "", c.kk && v.url ? `- 会社サイト: ${v.url}` : "",
    fy ? `- 決算期: ${+fy}月（直近の通期は ${ym(c.fy_end)}期）` : "", v.accounting ? `- 会計基準: ${v.accounting}` : "", c.employees ? `- 従業員: ${FMT.people(c.employees)}${c.kk ? "" : "（連結）"}` : "",
    s ? `- 直近の年次報告書: ${s.desc || docName(c)}（提出 ${s.filed}）` : ""].filter(Boolean).join("\n"), html: filingNote(c, F) };
}

function tNoData(c, F) {
  const n = nm(c);
  return { a: `**${n}について**\nこの質問の情報（経営者、本社、設立、取引先など）は、このサイトが集めているデータには入っていません。このサイトにあるのは、決算の数字・事業の内容・事業別の数字・大株主と関係会社・DX の取り組みです。${docName(c)}の原文${c.market === "jp" ? "（「企業の概況」「役員の状況」など）" : ""}でご確認ください。近い質問なら答えられます。`,
    html: filingNote(c, F), chips: topicChips(c) };
}

// 「〇〇のDXは？」: 利益率の順位ではなく、その会社の DX・デジタルの中身（特徴カード・テーマ・原文）と、同業のテーマとの比べ
async function tDX(c, F, P) {
  const n = nm(c), O = P.O, I = F.ins, me = O?.byId?.[c.id];
  const lines = [`**${n}のDX・デジタル**`], D = F.deep?.dx;
  if (D) {
    lines.push(`会社が掲げるDX戦略${D.name ? `「${D.name}」` : ""}: ${D.summary}`, ...(D.points || []).map(p => `- **${p.title}**: ${p.detail}`));
    if (D.kpis?.length) lines.push(`- 数字: ${D.kpis.map(k => `${k.label} ${k.value}`).join("、")}`);
  } else if (I?.dx) lines.push(I.dx.summary, ...I.dx.points.map(p => `- **${p.title}**: ${p.detail}`));
  const th = F.onto?.themes || [];
  if (th.length) lines.push("", `年次報告書で触れている取り組みテーマ: ${th.map(t => `${O.themes[t.id]}（${t.n}回）`).join("、")}`);
  // 同業（同じ細分類か業種・同じ国）のテーマと比べる
  const peers = (O?.companies || []).filter(x => x.id !== c.id && x.mk === c.market && (me?.sub ? x.sub === me.sub : x.s === me?.s) && (x.rev || 0) > 0)
    .sort((a, b) => toYen(b.rev, b.cur) - toYen(a.rev, a.cur)).slice(0, 12);
  const nT = x => Object.keys(x.t || {}).length, mine = Object.keys(me?.t || {});
  if (peers.length >= 3) {
    const cnt = {}; peers.forEach(x => Object.keys(x.t || {}).forEach(k => cnt[k] = (cnt[k] || 0) + 1));
    const common = Object.entries(cnt).filter(([k, v]) => v >= Math.max(2, peers.length / 3) && !mine.includes(k)).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${O.themes[k]}（${v}社）`);
    const only = mine.filter(k => !cnt[k]).map(k => O.themes[k]);
    const grp = me?.sub ? O.subs[me.sub] : O.sectors[me?.s];
    lines.push("", `**同じ${grp}の大手${peers.length}社と比べると**`);
    if (common.length) lines.push(`- 同業が多く触れているのに${n}の有報に出てこないテーマ: ${common.slice(0, 4).join("、")}`);
    if (only.length) lines.push(`- ${n}だけが触れているテーマ: ${only.join("、")}`);
    const top = peers.slice().sort((a, b) => nT(b) - nT(a))[0];
    if (top && nT(top) > nT(me || {})) lines.push(`- 触れているテーマが最も多いのは${short(top.name)}（${nT(top)}つ）。${n}は ${mine.length}つです。`);
  }
  const qs = typeof dxSentences === "function" ? dxSentences(F.text, 5) : [];
  const html = (qs.length ? `<p class="ang-lbl">原文でデジタル・AI・システムなどに触れている文</p>${qs.map(x => `<blockquote class="tq">「${esc(x.t)}」<cite>${esc(`${c.market === "jp" ? "有価証券報告書" : `年次報告書（${/^20-F/.test(F.text?.desc || "") ? "20-F" : "10-K"}）`} ${x.sec}`)}</cite></blockquote>`).join("")}` : (F.text?.dx?.length ? `<p class="ang-lbl">年次報告書で DX・デジタルに触れた文</p>${F.text.dx.slice(0, 4).map(t => `<blockquote class="tq">「${esc(t.slice(0, 200))}」</blockquote>`).join("")}` : ""))
    + (peers.length >= 3 ? qaTable([me, ...peers].filter(Boolean).slice(0, 10), [{ h: "会社", l: 1, v: x => `<a href="#co=${x.id}">${esc(short(x.name))}</a>` }, { h: "テーマの数", v: x => nT(x) }, { h: "主なテーマ（言及の多い順）", l: 1, v: x => esc(Object.entries(x.t || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => O.themes[k]).join("、") || "—") }]) : "")
    + (D?.src?.length ? `<p class="qa-note">DX戦略の出典: ${D.src.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a>`).join("、")}</p>` : "")
    + `<p class="qa-note">テーマは、年次報告書の DX に触れた文${c.market === "jp" ? "と「経営方針」" : ""}に決まった言葉が出てくるかで判定しています。書いていないことは、取り組んでいないという意味ではありません。</p>` + filingNote(c, F);
  if (lines.length === 1) lines.push("年次報告書の抜き出しの中に、DX・デジタルの取り組みの言葉は見つかりませんでした。");
  return { a: lines.join("\n"), html, chips: [peers[0] ? `${short(peers[0].name)}のDXは？` : null, `${n}のつながりは？`].filter(Boolean) };
}

// 「〇〇のつながりは？」: 株主・出資先・子会社・事業・似ている会社をまとめて（app.js の linkFacts / linkMap と同じ中身）
function tLinks(c, F, P) {
  const n = nm(c);
  if (!F.onto || !P.O) return { a: `**${n}のつながり**\nこの会社のつながりのデータはまだありません。`, html: filingNote(c, F) };
  const bt = F.text?.business || F.text?.sections?.business || "";
  const L = linkFacts(P.O, F.onto, F.ins, bt, F.gc);
  return { a: [`**${n}のつながり**（株主・出資先・子会社・事業）`, ...L.lines.map(l => `- ${l}`)].join("\n"),
    html: linkMap(P.O, F.onto, L) + more(`#co=${c.id}&t=rel`, `${n}の「つながり」タブで詳しく見る`),
    chips: [...L.cross.slice(0, 1).map(x => `${n}と${L.nmOf(x)}の関係は？`), `${n}の株主構成は？`, `${n}の子会社・グループ会社は？`] };
}

// 「AとBの関係は？」: 2社の間の資本のつながり（親子・出資・持ち合い・同じグループ）と、事業の重なり
async function ansPair(a, b, P) {
  const [Fa, Fb] = await Promise.all([coFiles(a.id), coFiles(b.id)]), O = P.O;
  const na = nm(a), nb = nm(b), lines = [`**${na}と${nb}の関係**`];
  const RJ = { parent: "親会社", other_related: "その他の関係会社", subsidiary: "子会社", associate: "関連会社" };
  // x が y の株をどれだけ持つか（x の「関係会社の状況」、y の「大株主の状況」「関係会社の状況（親会社など）」のどれかから）
  const owns = (Fx, Fy, x, y) => {
    const d = (Fx.onto?.links?.down || []).find(z => z.id === y.id), u = (Fy.onto?.links?.up || []).find(z => z.id === x.id), h = (Fy.onto?.links?.holders || []).find(z => z.id === x.id);
    if (!d && !u && !h) return null;
    const vote = d?.rel !== "holding" ? d?.vote ?? u?.vote : u?.vote, kind = d && d.rel !== "holding" ? RJ[d.rel] : null;
    return { vote, ratio: h?.ratio ?? d?.ratio, rank: h?.rank, kind };
  };
  const say = (o, nx, ny) => `${nx} → ${ny}: ${nx}が${o.vote != null ? `${ny}の議決権の **${o.vote}%**` : `${ny}の株の **${pct(o.ratio)}**`}を持っています${o.kind ? `（${ny}は${nx}の${o.kind}）` : o.rank ? `（${ny}の大株主の${o.rank}位）` : "（大株主）"}。`;
  const ab = owns(Fa, Fb, a, b), ba = owns(Fb, Fa, b, a);
  if (ab && ba) lines.push(`**お互いに株を持ち合う関係です。**`);
  if (ab) lines.push(`- ${say(ab, na, nb)}`);
  if (ba) lines.push(`- ${say(ba, nb, na)}`);
  const pa = (Fa.onto?.links?.up || []).find(x => x.rel === "parent" && x.id), pb = (Fb.onto?.links?.up || []).find(x => x.rel === "parent" && x.id);
  if (pa && pb && pa.id === pb.id) lines.push(`- どちらも**${nfk(short(O.byId[pa.id]?.name || pa.name))}**の子会社で、同じグループです。`);
  if (!ab && !ba && !(pa && pb && pa.id === pb.id)) lines.push(`有報の「関係会社の状況」「大株主の状況」では、2社の間に出資の関係は見つかりませんでした（大株主の上位10名と、主な関係会社の範囲で見ています）。`);
  // 事業の重なり
  const ba_ = new Set(Fa.onto?.business || []), bb = Fb.onto?.business || [], both = bb.filter(k => ba_.has(k)).map(k => O.business_types[k]).filter(Boolean);
  const sa = Fa.onto?.sector, sb = Fb.onto?.sector, secN = F => F.onto?.sector_name || F.view?.sector_name || "—";
  const same = sa && sa === sb, simi = (Fa.onto?.similar || []).some(x => x.id === b.id) || (Fb.onto?.similar || []).some(x => x.id === a.id);
  lines.push("", `**事業の重なり**`, `- ${same ? `同じ業種（${secN(Fa)}）です。` : `業種は${secN(Fa)}と${secN(Fb)}で違います。`}${simi ? "規模や稼ぐ力も近い「似ている会社」どうしです。" : ""}`);
  if (both.length) lines.push(`- どちらも営んでいる事業: ${both.join("、")}`);
  const r = ansCompanies([a, b], P);
  lines.push("", r.a.split("\n").slice(1).join("\n"));
  return { a: lines.join("\n"), html: (r.html || "") + more(`#co=${a.id}&t=rel`, `${na}のつながりを見る`) + more(`#co=${b.id}&t=rel`, `${nb}のつながりを見る`),
    chips: [`${na}の株主構成は？`, `${nb}の株主構成は？`] };
}

// 「〇〇の特許は？」「〇〇の水素の技術は？」: data/deep/<id>.json の tech（特許・発表で裏づけた重要技術）で答える。
// 質問に「水素」「粉」のような言葉があれば、それに当たる技術を先に出す
function tTech(c, F, P) {
  const n = nm(c), T = F.deep?.tech, q = qn(P?.q || "");
  if (!T) {
    const r = F.view?.annual?.at(-1)?.rnd;
    return { a: [`**${n}の重要技術・特許**`, `${n}の重要技術（特許や会社の発表で裏づけたもの）は、まだ整理できていません。深掘りを作った会社から順に足しています。`,
      r ? `研究開発費は ${moneyU(r, F.view?.currency)}（最新の決算期）です。` : null].filter(Boolean).join("\n"),
      html: `<p class="qa-note">特許そのものは <a href="https://www.j-platpat.inpit.go.jp/" target="_blank" rel="noopener">J-PlatPat</a> や <a href="https://patents.google.com/" target="_blank" rel="noopener">Google Patents</a> で会社名（出願人）から探せます。</p>` + filingNote(c, F) };
  }
  const items = T.items || [], said = x => (x.tags || []).filter(t => q.includes(qn(t)));
  const hits = items.filter(x => said(x).length), words = [...new Set(hits.flatMap(said))];
  const shown = [...hits, ...items.filter(x => !hits.includes(x))];
  const lines = [`**${n}の重要技術・特許**`, T.summary || ""];
  if (hits.length) lines.push("", `「${words.join("・")}」に関わる技術: ${hits.map(x => x.name).join("、")}`);
  shown.forEach(x => lines.push(`- **${x.name}**${x.stage ? `（${x.stage}）` : ""}: ${x.what}${x.why ? ` ${x.why}` : ""}`));
  if (T.patents?.length) lines.push("", `特許の数: ${T.patents.map(p => `${p.holder} ${p.year}年 特許${p.granted ?? "—"}件・公開${p.published ?? "—"}件`).join("、")}`);
  const evs = shown.flatMap(x => (x.evidence || []).filter(e => e.url).map(e => ({ ...e, of: x.name }))).slice(0, 8);
  const html = (evs.length ? `<p class="ang-lbl">裏づけ（特許公報・発表など）</p><ul class="src">${evs.map(e => `<li>${esc(e.kind || "")}: <a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.label)}</a>${e.date ? `（${esc(e.date)}）` : ""}</li>`).join("")}</ul>` : "")
    + more(`#co=${c.id}&t=tech`, `${n}の重要技術を見る`)
    + `<p class="qa-note">特許があることは、その技術が売上になっていることを意味しません。${esc(T.read || F.deep.read || "")} に読み取り。</p>`;
  return { a: lines.filter(x => x != null).join("\n"), html, chips: [`${n}の中計は？`, `${n}のDXは？`] };
}

// 買収するには: 会社ページの「買収するなら」と同じ提案（app.js の maPlan）
async function tMA(c, F) {
  const n = nm(c), v = F.view;
  if (!v) return { a: `**${n}を買収するには**\n決算データがまだありません。`, html: "" };
  const U = await loadUni(), sec = U?.companies.find(r => r[0] === c.id)?.[4];
  const row = c.takeover != null || c.unlisted ? c : sec ? (await loadSect(sec))?.[c.id] : null;
  const P = maPlan(v, row, F.rel, valuation(v, PRICES), F.seg);
  const lv = row?.takeover == null ? "" : `（買収されやすさの目安 ${row.takeover}点／100）`;
  const lines = [`**${n}を買収するなら、ファンドを使わないやり方**${lv}`,
    ...P.methods.map((m, i) => `${i + 1}. **${m.name}**${m.fit >= 3 ? "（向いている）" : ""}: ${m.why.filter(Boolean)[0] || m.how}`)];
  return { a: lines.join("\n"), html: maHtml(P) + `<p class="qa-note"><a href="#co=${esc(c.id)}">${esc(n)}の株主構成を見る →</a>　<a href="#ma=${esc(c.id)}">買い手候補・試算を見る →</a></p>`,
    chips: [`${coRef(c)}の買い手候補は？`, `${n}の株主構成は？`] };
}

const TOPIC_FN = { ma: tMA, links: tLinks, dx: tDX, holders: tHolders, parent: (c, F, P) => tGroup(c, F, P, "parent"), group: tGroup, segments: tSegments, regions: tRegions, history: tHistory,
  dividend: tDividend, valuation: tValuation, business: tBusiness, strategy: tStrategy, tech: tTech, risks: tRisks, peers: tPeers, profile: tProfile, nodata: tNoData };
async function ansTopics(c, topics, P) {
  const F = await coFiles(c.id);
  await loadPrices();
  let ts = topics.filter(t => TOPIC_FN[t]);
  if (ts.length > 1) ts = ts.filter(t => t !== "nodata");
  if (ts.includes("group") && ts.includes("parent")) ts = ts.filter(t => t !== "parent");
  if (ts.length > 1 && ts.includes("links")) ts = ts.filter(t => t !== "links");
  if (ts.includes("ma")) ts = ["ma"]; // 「買収するには」は株主・株価の話も含めて1つの答えに
  ts = ts.slice(0, 2);
  const rs = await Promise.all(ts.map(t => TOPIC_FN[t](c, F, P)));
  return { a: rs.map(r => r.a).join("\n\n"), html: rs.map(r => r.html || "").join(""), src: `${c.market === "jp" ? "有価証券報告書" : "10-K"}などから取り出したデータで、その場で組み立てた回答`,
    chips: [...new Set([...rs.flatMap(r => r.chips || []), ...topicChips(c, ts)])].slice(0, 4) };
}
// 会社ページで読み取れなかったとき: 答えられる質問を並べる
function ansCoFallback(c) {
  const n = nm(c);
  return { a: `質問をうまく読み取れませんでした。${n}については、たとえば次のことに答えられます。\n- 株主構成・親会社・子会社（${c.market === "jp" ? "有価証券報告書" : "10-K"}から）\n- 事業別・地域別の売上と利益、売上や利益率の推移\n- 同業との比較、競合、配当、株価と時価総額\n- 事業の内容、DX、今後の方針、リスク`,
    chips: [TOPIC_Q.holders(n), TOPIC_Q.segments(n), TOPIC_Q.history(n), TOPIC_Q.compare(n), TOPIC_Q.peers(n), TOPIC_Q.business(n)] };
}
// app.js が「用意した回答」との近さで答える前に、会社についての質問かどうかを見る
async function askTopicsOf(q) { const P = await parseQuestion(q); return P ? P.topics : []; }

// ---------------------------------------------------------------- 読み取れなかったとき
const EXAMPLES = ["どの業界が元気？", "面白い会社ある？", "日本とアメリカ、どっちが儲かってる？", "AIで伸びてる会社は？", "銀行って今どうなってる？", "親子上場はどのくらいある？", "半導体の会社で利益率が高いのは？", "日米の銀行を比べて", "AIに取り組む小売の会社は？", "情報・通信業で年収が高い会社は？",
  "トヨタとテスラを比べて", "アメリカの住宅会社の決算状況は？", "再生可能エネルギーを営む会社は？", "医薬品の決算状況は？"];
function ansFallback(P) {
  return { a: "ごめんなさい、この質問からは手がかりになる言葉（国・業界・会社・テーマ、または「元気」「儲かる」「面白い」のような見方）を拾えませんでした。ざっくりした聞き方で大丈夫なので、たとえば次のように聞いてみてください。",
    chips: EXAMPLES.slice(0, 6),
    html: `<p class="qa-chips"><a class="chip" href="#all">全業種を日米で比べる</a><a class="chip" href="#rel=">つながりで探す</a><a class="chip" href="#map">業界マップ</a></p>` };
}

// ---------------------------------------------------------------- 入口: 質問 → 回答
// st はその質問欄の文脈（前の質問の業界・国）。base はページの文脈（会社ページなら {co}, 業界ページなら {group}）
// 名簿に無い会社を聞かれたとき。買収されて上場をやめた会社なら、M&A の実例（data/ma/cases.json）から事情を添える
async function ansUnknownCo(P) {
  const t = qn(P.q), C = (await getJSON("data/ma/cases.json"))?.cases || [];
  const c = C.find(c => !c.target_id && c.status === "成立" && t.includes(qn(c.target.replace(/（.*?）/g, ""))));
  if (!c && !P.unknown) return null;
  const name = c ? c.target.replace(/（.*?）/g, "") : P.unknown;
  return { a: [`**「${name}」は、このサイトのデータにありません**`, c ? `${c.date.replace(/-0?/, "年")}月の案件で${c.buyer}が買収した会社です（${c.deal}）。いまは単独の決算データが無いため、数字では答えられません。`
    : "社名が変わった会社、上場をやめた会社、有価証券報告書を出していない非上場の会社や子会社などは、決算データが無いため答えられません。親会社や同じ業界の会社の名前で聞いてみてください。"].join("\n"),
    src: "上場企業の名簿と M&A の実例集", html: c ? `<p class="qa-note">出典: <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.src)}</a></p>` : "", chips: c?.buyer_id && UMAP[c.buyer_id] ? [`${UMAP[c.buyer_id][1]}の業績は？`, "M&Aの実例は？"] : [] };
}

async function answerQuestion(q, st = {}, base = {}) {
  const P = await parseQuestion(q);
  if (!P) return { a: "データを読み込めませんでした。時間をおいてもう一度お試しください。" };
  const tw = await ansTw(q, P, base).catch(e => (console.error(e), null)); // 台湾の会社・台湾についての質問（tw.js）
  if (tw) return { ...tw, st: {} };
  const eu = await ansEu(q, P, base).catch(e => (console.error(e), null)); // 欧州（eu.js）
  if (eu) return { ...eu, st: {} };
  const gone = await ansUnknownCo(P);
  if (gone) return { ...gone, st: {} };
  // 文脈: 業界も会社も書かれていなければ、前の質問かページの対象を引き継ぐ
  P.x = vagueOf(P);
  let scopes = [...P.groups.map(id => ({ kind: "group", id })), ...P.sectors.filter(s => !(s === "2050" && P.groups.length) && !P.groups.some(g => P.V.groups[g]?.sector === s)).map(id => ({ kind: "sector", id }))];
  const x = P.x, vague = x.mood || x.dim || x.rel || x.disc;
  // 「日本は？」「銀行は？」のような続きの質問は、前の質問の見方（どの業界が元気？ など）を引き継ぐ
  if (st.x && !vague && !P.met.length && !P.overview && !P.dx && !P.themes.length && !P.biz.length && !P.cmp && !P.why && !P.cos.length && !P.topics.length && (P.markets.length || scopes.length)) {
    Object.assign(x, st.x.x); P.met = st.x.met.map(k => P.V.metrics.find(m => m.key === k)); P.themes = st.x.themes; P.biz = st.x.biz; P.low = st.x.low;
  }
  const wide = x.dim || x.rel || x.disc; // 会社ではなく全体についての質問
  const asks = P.met.length || P.overview || P.dx || P.themes.length || P.biz.length || P.cmp || P.markets.length || P.why || vague;
  // 会社ページで「株主構成は？」「子会社は？」のように主語を省いた、その会社についての質問
  if (!scopes.length && !P.cos.length && base.co && !P.all && !wide && (x.abroad || P.topics.length || (P.biz.includes("overseas") && !P.themes.length))) P.cos = [base.co];
  if (!scopes.length && !P.cos.length && asks) {
    if (P.all) scopes = [{ kind: "all" }];
    else if (x.dim === "sector") scopes = [{ kind: "all" }];
    else if (st.scope) scopes = [st.scope];
    else if (base.co && !wide) P.cos = [base.co];
    else if (base.group) scopes = [{ kind: "group", id: base.group }];
    else if (P.themes.length || P.biz.length || P.dx) scopes = [{ kind: "onto" }];
    else scopes = [{ kind: "all" }]; // 業種の指定がなければ日米の全業種から
    if (!P.markets.length && st.markets && !P.cmp) P.markets = st.markets;
  }
  // 「AがBを買収したら？」「〇〇の買い手候補は？」「M&Aの実例は？」（ma.js）
  if (typeof ansMA === "function") {
    const r = await ansMA(q, P, scopes, base).catch(e => (console.error(e), null));
    if (r) return { ...r, st: {} };
  }
  // 「3年後の売上は？」「来年伸びそうな業界は？」のような未来の問いは、予測（forecast.js）で答える
  if (typeof ansForecast === "function" && FC_WORDS.test(qn(q)) && !SIM_WORDS.test(qn(q))) {
    const r = await ansForecast(q, P, scopes, base).catch(e => (console.error(e), null));
    if (r) return { ...r, st: {} };
  }
  // 「国際の今の課題と今後」のように、海外を表す言葉と「課題・今後」が離れていても、日本の会社1社についてなら海外事業の問いとして読む
  if (!x.abroad && P.cos.length === 1 && P.cos[0].startsWith("JP_") && typeof DEEP_RE !== "undefined" && DEEP_RE.test(q)) {
    const G = P.V.vague || {}, t = qn(q);
    const rg = Object.keys(G.regions || {}).find(k => G.regions[k].some(r => t.includes(qn(r))));
    if (rg) { x.abroad = rg; P.markets = ["jp"]; P.topics = []; }
  }
  // 日本の会社の海外事業・海外子会社（angles.js）
  if (x.abroad && (P.cos.length || scopes.length || !base.co)) {
    const cs = P.cos.length ? await rowsOf(P.cos.slice(0, 4)) : [];
    const r = await ansAbroad(P, scopes, cs).catch(e => (console.error(e), null));
    if (r) return { ...r, st: {} };
  }
  // 業界をまたぐテーマ（ゼネコンの人手不足・海外大型案件など）: 手で読み込んだテーマ横断カードがあればそれで答える（angles.js）
  if (!x.abroad && (P.cos.length || scopes.length)) {
    const cs = P.cos.length ? await rowsOf(P.cos.slice(0, 4)) : [], card = await themeCard(P, scopes, cs).catch(e => (console.error(e), null));
    const r = card && await ansTopic(card, P, cs).catch(e => (console.error(e), null));
    if (r) return { ...r, st: {} };
  }
  // 会社
  if (P.cos.length) {
    const cs = await rowsOf(P.cos.slice(0, 8));
    // 「AとBの関係は？」: 2社の資本のつながりと事業の重なり
    if (cs.length === 2 && P.topics.includes("links")) return { ...await ansPair(cs[0], cs[1], P), st: {} };
    if (cs.length > 1) return { ...ansCompanies(cs, P), st: {} };
    // 「〜を進化させるには？」「買収したら？」のような戦略の問いは、シナリオの計算（#sim=）へ案内する
    // 会社についての質問（株主・グループ・事業別・推移など）。「同業と比べて利益率は？」のように指標つきの比較は下の ansCompany へ
    let tps = P.topics.filter(t => !(t === "links" && (P.met.length || P.themes.length) && !/つながり|繋がり|資本|持ち合/.test(q)) && !(t === "peers" && P.met.length) && !(t === "history" && P.met.length && !P.met.some(m => HIST[m.key])));
    if (cs.length === 1 && !tps.length && P.biz.includes("overseas") && !P.themes.length) tps = ["regions"];
    // 「〇〇のDXは？」: 指標の指定がなければ、その会社の DX の中身で答える
    if (cs.length === 1 && !tps.length && P.dx && !P.met.length) tps = ["dx"];
    if (cs.length === 1 && SIM_WORDS.test(qn(q))) {
      const r = tps.length ? await ansTopics(cs[0], tps, P) : await ansCompany(cs[0], P), href = `#sim=${cs[0].id}&q=${encodeURIComponent(q)}`;
      return { ...r, a: `この問いは、打ち手を組み合わせたシナリオで計算してみるのが近道です。買収・売却・利益率の改善・新しい地域などを${nm(cs[0])}の決算と事業ごとの数字で試し、結果から次の一手を重ねられます。\n\n` + r.a,
        html: more(href, `${nm(cs[0])}のシナリオで試す`) + (r.html || ""), st: {} };
    }
    // 「トヨタグループってどんな感じ？」: 上場している子会社・関連会社をまとめて見る
    if (cs.length === 1 && /グループ|系列/.test(q) && !/子会社|関係会社|関連会社|グループ会社|どこのグループ|どこの系列/.test(q) && !P.met.length && !tps.some(t => ["strategy", "dx", "tech"].includes(t))) { const r = await ansGroup(cs[0], P); if (r) return { ...r, st: {} }; if (!tps.length) tps = ["links"]; }
    if (cs.length === 1 && tps.length) return { ...await ansTopics(cs[0], tps, P), st: {} };
    if (cs.length === 1) return { ...await ansCompany(cs[0], P), st: {},
      chips: [P.dx ? `${nm(cs[0])}の利益率は同業と比べてどう？` : `${nm(cs[0])}のDXは？`, ...(cs[0].market === "jp" && !P.met.some(m => m.key === "salary") ? [`${nm(cs[0])}の平均年収は？`] : [])] };
  }
  if (!scopes.length) {
    if (base.co) { const [c] = await rowsOf([base.co]); if (c) return ansCoFallback(c); }
    if (P.topics.length) return { ...ansFallback(P), a: "どの会社についての質問か読み取れませんでした。会社名を入れて聞いてください（例: 積水ハウスの株主構成は？）。会社ページの質問欄なら、会社名を省いても答えます。", chips: ["積水ハウスの株主構成は？", "トヨタの事業別の売上は？", "鹿島の売上の推移は？"] };
    return ansFallback(P);
  }
  const mks = P.markets.length ? P.markets : ["jp", "us"];
  const filt = rows => rows.filter(c => mks.includes(c.market));
  // 業界どうしを比べる
  if (scopes.length > 1) {
    const sides = await Promise.all(scopes.slice(0, 4).map(async sc => ({ label: (P.markets.length === 1 ? mkt(P.markets[0]) + "の" : "") + scopeLabel(sc, P), rows: filt(await scopeRows(sc, P)).filter(c => !isWide(sc) || isBig(c)) })));
    return { ...(ansCompare(sides, P.met[0], sides.map(s => s.label).join("と")) || ansFallback(P)), st: { scope: scopes[0], markets: P.markets } };
  }
  const sc = scopes[0], label = scopeLabel(sc, P);
  let rows = await scopeRows(sc, P);
  const next = { scope: sc, markets: P.markets };
  const other = mks.length === 1 ? (mks[0] === "jp" ? "us" : "jp") : null;
  const chips = [
    !P.met.length || P.overview ? `${mks.length === 1 ? mkt(mks[0]) + "の" : ""}${label}で利益率が高いのは？` : `${mks.length === 1 ? mkt(mks[0]) + "の" : ""}${label}の決算状況は？`,
    other && rows.some(c => c.market === other) ? `日米の${label}を比べて` : "",
    !P.dx && (sc.kind === "group" || sc.kind === "onto") ? `${mks.length === 1 ? mkt(mks[0]) + "の" : ""}${label}のDXは？` : "",
  ].filter(Boolean);
  // ざっくりした質問は、いくつかの角度から答える（angles.js）。null が返ったらこれまでどおり1つの表で答える
  if (!(P.dx && !P.themes.length && !P.biz.length && !x.dim) && !P.why) {
    const old = { themes: () => ansThemes(filt(rows), label, { ...P, met: P.met.slice(0, 1) }, sc), rank: m => ansRank(rows, label, mks, m, P, sc),
      compare: () => ansCompare(["jp", "us"].map(m => ({ label: `${mkt(m)}の${label}`, rows: rows.filter(c => c.market === m && (!isWide(sc) || isBig(c))) })), P.met[0], `日本と米国の${label}`),
      overview: () => ansOverview(rows, label, mks.filter(m => rows.some(c => c.market === m)), sc, P) };
    const r = await multiAngle(P, sc, mks, old).catch(e => (console.error(e), null));
    if (r) return { ...r, chips: [...new Set([...(r.chips || []), ...(sc.kind === "group" || sc.kind === "sector" ? chips : [])])].slice(0, 4), st: { ...next, x: { x: { mood: x.mood, dim: x.dim, rel: x.rel, disc: x.disc }, met: P.met.map(m => m.key), themes: P.themes, biz: P.biz, low: P.low } } };
  }
  // テーマ・事業の種類・DX
  if (P.themes.length || P.biz.length || (P.dx && !P.met.length)) {
    const r = await ansThemes(filt(rows), label, P, sc);
    if (r) return { chips, ...r, st: next };
  }
  // 日本と米国を比べる
  if ((P.both || (P.cmp && !P.markets.length)) && rows.some(c => c.market === "jp") && rows.some(c => c.market === "us")) {
    const sides = ["jp", "us"].map(m => ({ label: `${mkt(m)}の${label}`, rows: rows.filter(c => c.market === m && (!isWide(sc) || isBig(c))) }));
    const r = ansCompare(sides, P.met[0], `日本と米国の${label}`);
    if (r) {
      const card = sc.kind === "group" ? await getJSON(`data/insight/sector_${sc.id}.json`) : null;
      if (card?.headline) r.a = `**${card.headline}**\n${card.lead || ""}\n\n` + r.a + (P.why && card.points ? "\n" + card.points.map(p => `- ${p.title}: ${p.detail}`).join("\n") : "");
      return { ...r, chips: chips.filter(c => !c.startsWith("日米")), st: next };
    }
  }
  const met = P.met[0];
  if (met && !(P.overview && ["recent", "size", "growth"].includes(met.key))) { const r = ansRank(rows, label, mks, met, P, sc); return { ...r, chips: [...(r.chips || []), ...chips].slice(0, 3), st: next }; }
  const r = await ansOverview(rows, label, mks.filter(m => rows.some(c => c.market === m)), sc, P);
  return r ? { ...r, chips: chips.filter(c => !c.includes("決算状況")), st: next } : ansFallback(P);
}
