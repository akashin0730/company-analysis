"use strict";
// 質問欄の答えを、手元のデータ（決算指標・特徴カード・つながり）からブラウザの中で組み立てる。サーバーも AI も使わない。
// 質問の言葉は data/onto/vocab.json の辞書で「国・業種・会社・指標・話題」に読み替え、該当する会社を集計して
// 文章＋棒グラフ＋表で返す。app.js より後に読み込み、app.js の関数（getJSON, pct, moneyU, loadUni, loadOnto など）を使う。

let VOCAB = null, CO_KEYS = null, UMAP = null;
const SECT = {};
const loadVocab = async () => VOCAB ||= await getJSON("data/onto/vocab.json");
const loadSect = code => SECT[code] ||= getJSON(`data/u/sector/${code}.json`).then(d => Object.fromEntries((d?.companies || []).map(c => [c.id, c])));
const qn = s => String(s ?? "").toLowerCase().normalize("NFKC").replace(/[\s、。,.!?「」『』()（）・･\-ー―'"]/g, m => m === "ー" ? m : "");
const GROUP_PAGE = { gc: "#ind=gc", home: "#ind=home", plant: "#ind=plant" };
const FMT = {
  pct: v => pct(v), signPct: v => signPct(v), yen: v => v == null ? "—" : Math.round(v / 1e4).toLocaleString("ja-JP") + "万円",
  age: v => v == null ? "—" : v.toFixed(1) + "歳", people: v => v == null ? "—" : Math.round(v).toLocaleString("ja-JP") + "人",
};
const fmtM = (met, c, v = val(met, c)) => met.fmt === "money" ? moneyU(v, c.currency) : FMT[met.fmt](v);
const val = (met, c) => met.field === "margin" ? margin(c) : c[met.field] ?? null;
// 並べるときの値（金額は円にそろえる）
const sortVal = (met, c) => { const v = val(met, c); return v == null ? null : met.fmt === "money" ? v * (FX[c.currency] ?? USDJPY) : v; };
const nm = c => { let n = short(c.name); for (let i = 0; i < 3; i++) n = n.replace(/[,\s]*(?:\/[A-Z]{2,}\/|Inc\.?|INC\.?|Corp\.?|CORP\.?|Corporation|CORPORATION|Ltd\.?|LTD\.?|Limited|LIMITED|Co\.|CO\.?|Company|COMPANY|plc|PLC|N\.V\.|S\.A\.|& ?$)\s*$/, "").trim(); return n || c.name; };
const coA = c => `<a href="#co=${c.id}"><i class="dot ${c.market}"></i>${esc(nm(c))}</a>`;
const coT = c => `${nm(c)}（${mkt(c.market)}）`;
const isBig = c => (yenSize(c) ?? 0) >= 1e10; // 売上100億円以上（業種の中央値と同じ足切り）
const periodName = c => !c.latest_interim_months ? "直近" : c.latest_interim_months === 3 ? "直近の四半期" : c.latest_interim_months === 6 ? "直近の半期" : `直近${c.latest_interim_months}か月`;
const mode = a => { const n = {}; a.forEach(x => n[x] = (n[x] || 0) + 1); return Object.entries(n).sort((x, y) => y[1] - x[1])[0]?.[0]; };

// ---------------------------------------------------------------- 会社名の索引
function buildCoKeys(U, V) {
  const words = new Set();
  const addW = ws => ws.forEach(w => w.startsWith("re:") || words.add(qn(w)));
  Object.values(V.markets).forEach(addW); Object.values(V.groups).forEach(g => addW(g.words)); Object.values(V.sectors).forEach(addW);
  V.metrics.forEach(m => addW(m.words)); Object.values(V.themes).forEach(addW); Object.values(V.business_types).forEach(addW);
  ["日本", "米国", "東京", "大阪", "中央", "全国", "第一", "日米", "世界", "海外", "国際"].forEach(w => words.add(w));
  const map = new Map(), full = new Set(), seen = new Set();
  const add = (id, k, isFull) => {
    if (!k || k.length < 2 || words.has(k)) return;
    if (/^[a-z0-9&]+$/.test(k) && k.length < 4) return;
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
    }
  }
  // 2社以上に当たる言葉（「三井」など）は、正式名でない限り使わない
  const keys = [...map].filter(([k, ids]) => ids.size === 1 || full.has(k)).map(([k, ids]) => [k, [...ids][0]]);
  // よく使う呼び名（トヨタ、アップルなど）
  Object.entries(V.aliases || {}).forEach(([k, id]) => keys.push([qn(k), id]));
  return keys;
}

// ---------------------------------------------------------------- 質問を読み取る
async function parseQuestion(q) {
  const [V, U, O] = await Promise.all([loadVocab(), loadUni(), loadOnto()]);
  if (!V || !U) return null;
  UMAP ||= Object.fromEntries(U.companies.map(c => [c[0], c]));
  CO_KEYS ||= buildCoKeys(U, V);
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
  for (const [k, id] of CO_KEYS) for (let i = t.indexOf(k); i >= 0; i = t.indexOf(k, i + 1)) hits.push({ kind: "co", id, i, n: k.length });
  // 長い言葉を優先し、重なる短い言葉は捨てる（「日米」の中の「米」、「住宅ローン」の中の「住宅」など）
  hits.sort((a, b) => b.n - a.n || a.i - b.i);
  const used = [], kept = [];
  for (const h of hits) if (!used.some(([s, e]) => h.i < e && s < h.i + h.n)) { used.push([h.i, h.i + h.n]); kept.push(h); }
  kept.sort((a, b) => a.i - b.i);
  const of = kind => [...new Set(kept.filter(h => h.kind === kind).map(h => h.id))];
  const cos = of("co");
  // ティッカー（DHI など）と証券コード（1812 など）
  for (const m of q.matchAll(/(?<![A-Za-z])[A-Z]{2,5}(?![A-Za-z])/g)) if (!V.stop_tickers.includes(m[0]) && UMAP["US_" + m[0]] && !cos.includes("US_" + m[0])) cos.push("US_" + m[0]);
  for (const m of q.normalize("NFKC").matchAll(/(?<![0-9])[0-9]{3}[0-9A-Z](?![0-9年期月日%万億円社人歳])/g)) if (UMAP["JP_" + m[0]] && !cos.includes("JP_" + m[0])) cos.push("JP_" + m[0]);
  const has = ws => ws.some(w => t.includes(qn(w)));
  const mk = of("mk"), mets = of("met").sort((a, b) => V.metrics.findIndex(m => m.key === a) - V.metrics.findIndex(m => m.key === b));
  return {
    q, V, U, O, cos, groups: of("grp"), sectors: of("sec"), themes: of("theme"), biz: of("biz"),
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
  return ids.map(id => idx[id] || got[id]).filter(Boolean);
}
// 業種（つながりの細分類・東証33業種・重点38社・全社）の会社
async function scopeRows(sc, P) {
  const { V, O } = P;
  if (sc.kind === "group") {
    const g = V.groups[sc.id] || {}, ex = new Set(g.exclude || []);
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
const scopeLink = sc => sc.kind === "group" ? (GROUP_PAGE[sc.id] || `#rel=sub:${sc.id}`) : sc.kind === "sector" ? `#sec=${sc.id}` : sc.kind === "onto" ? "#rel=" : sc.kind === "all" ? "#all" : "#list";
const isWide = sc => sc.kind === "sector" || sc.kind === "all" || sc.kind === "onto";

// ---------------------------------------------------------------- 部品（棒グラフ・表・おすすめの質問）
function qaBars(items, { cap, fmt }) {
  if (!items.length) return "";
  const vs = items.map(x => x.v), lo = Math.min(0, ...vs), hi = Math.max(0, ...vs), span = hi - lo || 1, zero = -lo / span * 100;
  const mks = new Set(items.map(x => x.c?.market).filter(Boolean));
  return `<div class="qa-bars"><p class="qa-cap">${esc(cap)}${mks.size > 1 ? ' <span class="qa-leg"><i class="dot jp"></i>日本 <i class="dot us"></i>米国</span>' : ""}</p>
    ${items.map(x => { const w = Math.abs(x.v) / span * 100, l = x.v >= 0 ? zero : zero - w, lab = fmt(x);
      return `<div class="qb${x.me ? " me" : ""}" title="${esc((x.label || nm(x.c)) + " " + lab)}"><span class="qb-n">${x.c ? `<a href="#co=${x.c.id}"><i class="dot ${x.c.market}"></i>${esc(x.label || nm(x.c))}</a>` : esc(x.label)}</span>
        <span class="qb-t">${lo < 0 ? `<i class="qb-z" style="left:${zero}%"></i>` : ""}<i class="qb-b ${x.c?.market || "x"}" style="left:${l}%;width:${Math.max(w, 0.6)}%"></i></span>
        <span class="qb-v ${x.signed ? cls(x.v) : ""}">${esc(lab)}</span></div>`; }).join("")}</div>`;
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
      `- 売上: 増収 ${up}社・減収 ${dn}社。最大は${coT(big[0])}の ${moneyU(big[0].revenue, big[0].currency)}`,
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
  const html = qaBars(shown.filter(c => c.rev_growth != null).sort((a, b) => b.rev_growth - a.rev_growth).map(c => ({ c, v: c.rev_growth, signed: true })),
      { cap: "売上の前期比（通期）", fmt: x => signPct(x.v) })
    + qaTable(shown, [{ h: "会社", l: 1, v: coA }, { h: "決算期", v: c => ym(c.fy_end) }, { h: "売上", v: c => moneyU(c.revenue, c.currency) },
      { h: "前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) },
      ...(rec ? [{ h: "直近の前年比", v: c => `<span class="${cls(c.latest_interim_yoy)}">${signPct(c.latest_interim_yoy)}</span>` }] : [])])
    + `<p class="qa-note">${marginNote(shown)}「直近の前年比」は最新の四半期（日本は半期の会社が多い）の売上の前年同期比。</p>`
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
  const low = P.low;
  r.sort((a, b) => low ? sortVal(met, a) - sortVal(met, b) : sortVal(met, b) - sortVal(met, a));
  const signed = met.fmt === "signPct" || met.key === "margin" || met.key === "fcf";
  const meds = mks.map(m => { const v = median(r.filter(c => c.market === m).map(c => val(met, c))); return v == null ? "" : `${mkt(m)} ${met.fmt === "money" ? "" : FMT[met.fmt](v)}`; }).filter(s => s && !/ $/.test(s));
  const a = [`${mks.length > 1 ? "日米の" : mkt(mks[0]) + "の"}${label}で、${met.label}が${low ? "低い" : "高い"}順です（${r.length}社${isWide(sc) && met.fmt !== "money" ? "、売上100億円以上" : ""}）。`,
    ...r.slice(0, 5).map((c, i) => `${i + 1}. **${nm(c)}**（${mkt(c.market)}）${fmtM(met, c)}`),
    meds.length && met.fmt !== "money" ? `中央値は ${meds.join("、")} です。` : "",
    note, met.fmt === "money" && mks.length > 1 ? "日米をまたぐ並びは、1ドル150円の目安で円に直して比べています。" : "",
    met.key === "margin" ? marginNote(r) : ""].filter(Boolean).join("\n");
  const top = r.slice(0, 12);
  const html = qaBars(top.map(c => ({ c, v: met.fmt === "money" ? sortVal(met, c) : val(met, c), signed })),
      { cap: `${met.label}${low ? "（低い順）" : ""}`, fmt: x => fmtM(met, x.c) })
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
    + (key.fmt === "money" ? "" : qaBars(all.map(c => ({ c, v: val(key, c), signed: key.fmt === "signPct" })), { cap: `${key.label}の上位`, fmt: x => fmtM(key, x.c) }));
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
    const q = top.map((c, i) => { const th = det[i]?.themes?.find(x => x.id === P.themes[0]); return `- **${nm(c)}**（${mkt(c.market)}）${th?.quote ? `「${th.quote.slice(0, 70)}${th.quote.length > 70 ? "…" : ""}」` : ""}`; });
    return { a: [`${where}${P.biz.length ? `で${P.biz.map(b => O.business_types[b]).join("・")}を営み、` : "で"}「${tl}」に触れている会社は ${hit.length.toLocaleString()}社です（年次報告書の原文に関連する言葉が出てくるかで判定）。`, ...q,
        hit.length > 4 ? `ほかに ${hit.slice(4, 10).map(nm).join("、")}${hit.length > 10 ? " など" : ""}。` : ""].filter(Boolean).join("\n"),
      html: qaTable(hit.slice(0, 15), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(O.sectors[c.n.s] || "") }, { h: "売上", v: c => moneyU(c.revenue, c.currency) },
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
        `売上が大きいのは ${hit.slice(0, 5).map(c => `${nm(c)}（${mkt(c.market)}）`).join("、")}。`,
        ts.length > 1 ? `業種の内訳は ${ts.map(([k, n]) => `${O.sectors[k]} ${n}社`).join("、")} など、業種をまたいでいます。` : ""].filter(Boolean).join("\n"),
      html: qaTable(hit.slice(0, 15), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(O.sectors[c.n.s] || "") }, { h: "売上", v: c => moneyU(c.revenue, c.currency) },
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
  const html = qaBars(ts.map(([k, n]) => ({ label: O.themes[k], v: n })), { cap: "テーマに触れている会社の数", fmt: x => x.v.toLocaleString() + "社" })
    + `<p class="qa-chips">${ts.map(([k]) => `<a class="chip" href="#rel=${["theme:" + k, ...scRel].join("+")}">${esc(O.themes[k])}</a>`).join("")}</p>`
    + `<p class="qa-note">テーマは年次報告書の原文に決まった言葉が出てくるかで自動判定しています。言葉が出てくるだけで、力の入れ具合までは測れません。</p>`;
  return { a, html };
}

// ---------------------------------------------------------------- 回答: 会社
async function peersOf(c, P) {
  const g = INDEX.companies.find(x => x.id === c.id)?.sector || P.O?.byId?.[c.id]?.sub;
  if (g && P.V.groups[g]) return { label: scopeLabel({ kind: "group", id: g }, P), rows: await scopeRows({ kind: "group", id: g }, P), link: scopeLink({ kind: "group", id: g }) };
  const sec = UMAP[c.id]?.[4];
  return sec ? { label: P.U.sectors[sec], rows: Object.values(await loadSect(sec)).filter(isBig), link: `#sec=${sec}` } : null;
}
async function ansCompany(c, P) {
  const met = P.met[0], peers = await peersOf(c, P);
  const same = peers?.rows.filter(x => x.market === c.market) || [];
  const d = DIGEST[c.id];
  const pos = (m, v = val(m, c)) => { const r = same.filter(x => val(m, x) != null).sort((a, b) => sortVal(m, b) - sortVal(m, a));
    const i = r.findIndex(x => x.id === c.id); return i < 0 || r.length < 3 ? "" : `（${mkt(c.market)}の${peers.label} ${r.length}社中 ${i + 1}位、中央値 ${m.fmt === "money" ? moneyU(median(r.map(x => val(m, x))), c.currency) : FMT[m.fmt](median(r.map(x => val(m, x))))}）`; };
  const M = k => P.V.metrics.find(m => m.key === k);
  const lines = [`**${c.name}**（${mkt(c.market)}${peers ? "・" + peers.label : ""}、${ym(c.fy_end)}期）${d?.one_liner ? "\n" + d.one_liner : ""}`];
  if (P.dx || P.themes.length) {
    const n = P.O?.byId?.[c.id];
    const ts = Object.keys(n?.t || {});
    lines.push(d?.dx ? `DX: ${d.dx}` : "", ts.length ? `年次報告書で触れている取り組み: ${ts.map(t => P.O.themes[t]).join("、")}` : "",
      !d?.dx && !ts.length ? "年次報告書の抜き出しの中に、DX・デジタルの取り組みの言葉は見つかりませんでした。会社ページの「つながり」「出典」で原文を確認できます。" : "");
  }
  if (met) {
    if (met.jp_only && c.market === "us") lines.push(`米国の年次報告書（10-K）には${met.label}の開示がありません。`);
    else lines.push(`- ${met.label}: **${fmtM(met, c)}**${pos(met)}`);
  }
  if (!met || P.overview) {
    lines.push(met?.key === "size" ? "" : `- 売上: ${moneyU(c.revenue, c.currency)}（前期比 ${signPct(c.rev_growth)}）${pos(M("size"))}`,
      met?.key === "margin" ? "" : `- 利益率（税引前）: ${pct(margin(c))}${pos(M("margin"))}`, `- ROE ${pct(c.roe)}・自己資本比率 ${pct(c.equity_ratio)}`,
      c.latest_interim_yoy != null ? `- ${periodName(c)}（${ym(c.latest_interim_end)}まで）の売上: 前年同期比 ${signPct(c.latest_interim_yoy)}` : "",
      c.avg_salary ? `- 平均年収 ${FMT.yen(c.avg_salary)}（平均 ${FMT.age(c.avg_age)}）` : "");
  }
  const bm = met && !(met.jp_only && c.market === "us") ? met : M("margin");
  const r = same.filter(x => val(bm, x) != null).sort((a, b) => sortVal(bm, b) - sortVal(bm, a));
  let top = r.slice(0, 10); if (!top.some(x => x.id === c.id) && val(bm, c) != null) top = [...top.slice(0, 9), c];
  const html = (top.length > 2 ? qaBars(top.map(x => ({ c: x, v: bm.fmt === "money" ? sortVal(bm, x) : val(bm, x), me: x.id === c.id, signed: bm.fmt === "signPct" })),
      { cap: `${mkt(c.market)}の${peers.label}の${bm.label}`, fmt: x => fmtM(bm, x.c) }) : "") + more(`#co=${c.id}`, `${nm(c)}を詳しく見る`);
  return { a: lines.filter(Boolean).join("\n"), html };
}
function ansCompanies(cs, P) {
  const met = P.met[0] || P.V.metrics.find(m => m.key === "margin");
  const r = cs.filter(c => val(met, c) != null).sort((a, b) => sortVal(met, b) - sortVal(met, a));
  const a = [`${cs.map(nm).join("・")}を比べました。`,
    r.length === 2 ? `${met.label}は **${nm(r[0])}**（${fmtM(met, r[0])}）が ${nm(r[1])}（${fmtM(met, r[1])}）より${met.key === "size" ? "大きい" : "高い"}です。`
      : r.length > 2 ? `${met.label}は **${nm(r[0])}**（${fmtM(met, r[0])}）が最も${met.key === "size" ? "大きく" : "高く"}、${nm(r.at(-1))}（${fmtM(met, r.at(-1))}）が最も${met.key === "size" ? "小さい" : "低い"}です。` : "",
    ...cs.filter(c => DIGEST[c.id]?.one_liner).map(c => `- **${nm(c)}**: ${DIGEST[c.id].one_liner}`)].filter(Boolean).join("\n");
  const html = qaTable(cs, [{ h: "会社", l: 1, v: coA }, { h: "決算期", v: c => ym(c.fy_end) }, { h: "売上", v: c => moneyU(c.revenue, c.currency) },
    { h: "前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) }, { h: "ROE", v: c => pct(c.roe) },
    { h: "自己資本比率", v: c => pct(c.equity_ratio) }, ...(cs.some(c => c.avg_salary) ? [{ h: "平均年収", v: c => FMT.yen(c.avg_salary) }] : []),
    ...(P.met[0] && !["size", "growth", "margin", "roe", "equity", "salary"].includes(P.met[0].key) ? [{ h: esc(P.met[0].label), v: c => fmtM(P.met[0], c) }] : [])])
    + (r.length > 1 && met.fmt !== "money" ? qaBars(r.map(c => ({ c, v: val(met, c), signed: met.fmt === "signPct" })), { cap: met.label, fmt: x => fmtM(met, x.c) }) : "");
  return { a, html };
}

// ---------------------------------------------------------------- 読み取れなかったとき
const EXAMPLES = ["半導体の会社で利益率が高いのは？", "日米の銀行を比べて", "AIに取り組む小売の会社は？", "情報・通信業で年収が高い会社は？",
  "トヨタとテスラを比べて", "アメリカの住宅会社の決算状況は？", "再生可能エネルギーを営む会社は？", "医薬品の決算状況は？"];
function ansFallback(P) {
  return { a: "質問から、国・業種・会社名・知りたいこと（売上、利益率、伸び、年収、DX など）を読み取れませんでした。言葉を変えるか、次のような聞き方を試してください。",
    chips: EXAMPLES.slice(0, 6),
    html: `<p class="qa-chips"><a class="chip" href="#all">全業種を日米で比べる</a><a class="chip" href="#rel=">つながりで探す</a><a class="chip" href="#map">業界マップ</a></p>` };
}

// ---------------------------------------------------------------- 入口: 質問 → 回答
// st はその質問欄の文脈（前の質問の業界・国）。base はページの文脈（会社ページなら {co}, 業界ページなら {group}）
async function answerQuestion(q, st = {}, base = {}) {
  const P = await parseQuestion(q);
  if (!P) return { a: "データを読み込めませんでした。時間をおいてもう一度お試しください。" };
  // 文脈: 業界も会社も書かれていなければ、前の質問かページの対象を引き継ぐ
  let scopes = [...P.groups.map(id => ({ kind: "group", id })), ...P.sectors.filter(s => !(s === "2050" && P.groups.length)).map(id => ({ kind: "sector", id }))];
  const asks = P.met.length || P.overview || P.dx || P.themes.length || P.biz.length || P.cmp || P.markets.length || P.why;
  if (!scopes.length && !P.cos.length && asks) {
    if (P.all) scopes = [{ kind: "all" }];
    else if (st.scope) scopes = [st.scope];
    else if (base.co) P.cos = [base.co];
    else if (base.group) scopes = [{ kind: "group", id: base.group }];
    else if (P.themes.length || P.biz.length || P.dx) scopes = [{ kind: "onto" }];
    else scopes = [{ kind: "all" }]; // 業種の指定がなければ日米の全業種から
    if (!P.markets.length && st.markets && !P.cmp) P.markets = st.markets;
  }
  // 会社
  if (P.cos.length) {
    const cs = await rowsOf(P.cos.slice(0, 8));
    if (cs.length > 1) return { ...ansCompanies(cs, P), st: {} };
    if (cs.length === 1) return { ...await ansCompany(cs[0], P), st: {},
      chips: [P.dx ? `${nm(cs[0])}の利益率は同業と比べてどう？` : `${nm(cs[0])}のDXは？`, ...(cs[0].market === "jp" && !P.met.some(m => m.key === "salary") ? [`${nm(cs[0])}の平均年収は？`] : [])] };
  }
  if (!scopes.length) return ansFallback(P);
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
