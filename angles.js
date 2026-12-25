"use strict";
// ざっくりした質問に、いくつかの角度から答える（ask.js の続き。サーバーも AI も使わず、ブラウザの中で集計する）。
// 考え方: つながり（オントロジー）の「もの」= 国・業種・主力事業・取り組みテーマ・親子関係 を、それぞれ1つの「切り口」とみなす。
// 質問に合う会社の集まりを切り口ごとに集計し、差がはっきり出た切り口から順に「角度」として並べる。
// どの角度が出るかは決め打ちではなく、その質問のデータで差が大きいものが選ばれる。言い換えの言葉は vocab.json の vague に。

const MOOD_MET = { up: "growth", down: "growth", stable: "equity", rich: "margin" };
const mOf = (P, k) => P.V.metrics.find(m => m.key === k);
// 集計に使う値。売上の取り方が合っていない会社（利益率 ±100% 超、伸び ±300% 超）は外す。金額は円にそろえる
const mv = (met, c) => {
  const v = met.fmt === "money" ? sortVal(met, c) : val(met, c);
  if (v == null || !isFinite(v)) return null;
  if ((met.key === "margin" || met.key === "net") && Math.abs(v) > 1) return null;
  if (["growth", "recent", "cagr"].includes(met.key) && Math.abs(v) > 3) return null;
  return v;
};
const mmed = (met, rows) => median(rows.map(c => mv(met, c)));
const fv = (met, v) => v == null ? "—" : met.fmt === "money" ? moneyIn(v, "JPY", "JPY") : FMT[met.fmt](v);
const fdiff = (met, d) => met.fmt === "yen" ? `${Math.abs(Math.round(d / 1e4)).toLocaleString("ja-JP")}万円` : met.fmt === "age" ? `${Math.abs(d).toFixed(1)}歳`
  : met.fmt === "people" ? `${Math.abs(Math.round(d)).toLocaleString("ja-JP")}人` : `${Math.abs(d * 100).toFixed(1)}ポイント`;
const isSigned = met => met.fmt === "signPct" || ["margin", "net", "fcf"].includes(met.key);
const hiW = (met, low) => met.key === "size" ? (low ? "小さい" : "大きい") : ["growth", "recent", "cagr"].includes(met.key) ? (low ? "伸び悩んでいる" : "伸びている") : low ? "低い" : "高い";
const jpOnly = (met, mks) => met.jp_only ? mks.filter(m => m === "jp") : mks;
const mkPre = mks => mks.length === 1 ? mkt(mks[0]) + "の" : "";
const groupBy = (rows, f) => { const g = new Map(); rows.forEach(c => { const k = f(c); if (k != null) (g.get(k) || g.set(k, []).get(k)).push(c); }); return g; };
const listJa = a => a.join("、");
// 親子関係の確かめ: 親の連結売上は子の売上を含むはずなので、親のほうが小さい組は社名の取り違えとみなして使わない
const yenOf = n => n?.rev == null ? null : toYen(n.rev, n.cur);
const okPar = (p, k) => !!p && !!k && (yenOf(p) == null || yenOf(k) == null || yenOf(p) >= yenOf(k) * 0.9);
const parOf = (O, id) => (O?.byId[id]?.par || []).find(p => okPar(O.byId[p], O.byId[id])) || null;
const kidsOf = (O, id) => (O?.byId[id]?.kids || []).filter(k => okPar(O.byId[id], O.byId[k]));
const nmList = (rows, f) => listJa(rows.map(c => `**${nm(c)}**${f ? `（${f(c)}）` : ""}`));

// ---------------------------------------------------------------- 質問のあいまいな言葉を読む
// 気分（元気・苦しい・安定・面白い）、切り口（どの業界・どのテーマ・どの事業）、関係（親子上場・グループ）、
// データに直接は無い話題の読み替え（円安 → 海外事業を営む日本の会社、など）
function vagueOf(P) {
  const G = P.V.vague || {}, t = qn(P.q), has = ws => (ws || []).some(w => w.startsWith("re:") ? new RegExp(w.slice(3), "i").test(t) : t.includes(qn(w)));
  const first = o => Object.keys(o || {}).find(k => has(o[k])) || null;
  const x = { mood: first(G.moods), dim: first(G.dims), rel: has(G.relations), disc: has(G.discover), notes: [] };
  for (const p of G.proxies || []) {
    if (!has(p.words) || P.groups.length || P.sectors.length) continue;
    if (p.biz && !P.biz.length) P.biz = p.biz.slice();
    if (p.themes && !P.themes.length) P.themes = p.themes.slice();
    if (p.sectors) P.sectors = p.sectors.slice();
    if (p.markets && !P.markets.length) P.markets = p.markets.slice();
    if (p.mood && !x.mood) x.mood = p.mood;
    if (p.note) x.notes.push(p.note);
  }
  // 「日本の〇〇の米国子会社／海外事業」: 国どうしの比較ではなく、日本の会社が海外でやっている事業の話
  const rg = Object.keys(G.regions || {}).find(k => G.regions[k].some(r => (G.abroad_words || []).some(w => new RegExp(`${qn(r)}(の|での|における|にある)?${qn(w)}`).test(t))));
  if (rg) { x.abroad = rg; P.markets = ["jp"]; P.both = false; P.cmp = false; P.biz = P.biz.filter(b => b !== "overseas"); P.topics = []; }
  if (x.mood === "down") P.low = true;
  return x;
}

// ---------------------------------------------------------------- 角度（切り口ごとの集計）
// どの角度も { key, title, say（1〜2文）, html（小さなグラフ）, q（掘り下げる質問）, score（差の大きさ。大きいほど先に出す）} を返す。出せないときは null
const barsOf = (items, cap, met, extra = {}) => qaBars(items.map(x => ({ signed: isSigned(met), ...x })), { cap, fmt: x => x.f || fv(met, x.v), spot: false, neg: NEG_WORD[met.key], ...extra });
// ばらつきの目安（差が「大きい」かどうかを、その集まりの中のばらつきと比べて決める）
const spreadOf = (met, rows) => { const vs = rows.map(c => mv(met, c)).filter(v => v != null), m = median(vs); return median(vs.map(v => Math.abs(v - m))) || 1e-9; };

// 業種ごと（国ごとに分けて中央値を比べる）
function aSector(C, met, { low = false, min = 5 } = {}) {
  const per = jpOnly(met, C.mks).map(m => {
    const g = [...groupBy(C.S.filter(c => c.market === m && mv(met, c) != null), c => c.sector)].filter(([, r]) => r.length >= min)
      .map(([k, r]) => ({ k, n: r.length, v: mmed(met, r) })).sort((a, b) => low ? a.v - b.v : b.v - a.v);
    return { m, g };
  }).filter(x => x.g.length >= 4);
  if (!per.length) return null;
  const U = C.P.U.sectors, sp = spreadOf(met, C.S);
  const say = per.map(({ m, g }) => `${mkt(m)}では${listJa(g.slice(0, 3).map(x => `**${U[x.k]}**（${fv(met, x.v)}）`))}が${hiW(met, low)}ほうで、`
    + `反対側は${listJa(g.slice(-2).reverse().map(x => `${U[x.k]}（${fv(met, x.v)}）`))}です。`).join("\n");
  const html = per.map(({ m, g }) => barsOf([...g.slice(0, 6), ...(g.length > 8 ? g.slice(-2) : g.slice(6))].map(x => ({ label: U[x.k], v: x.v, mk: m, q: `${mkt(m)}の${U[x.k]}はどう？` })),
    `${mkt(m)}・業種ごとの${met.label}（中央値${g.length > 8 ? "、上位6と下位2" : ""}）`, met)).join("");
  return { key: "sector", title: `業種で分けると`, say, html, score: Math.max(...per.map(({ g }) => Math.abs(g[0].v - g.at(-1).v))) / sp, top: per };
}
// 日本と米国
function aMarket(C, met) {
  if (C.mks.length < 2 || met.jp_only) return null;
  const side = m => C.S.filter(c => c.market === m), j = side("jp"), u = side("us");
  if (j.length < 3 || u.length < 3) return null;
  const mets = [met, ...["growth", "margin", "roe"].filter(k => k !== met.key).map(k => mOf(C.P, k))].filter(m => m.fmt !== "money").slice(0, 3);
  if (!mets.length) return null;
  const rows = mets.map(m => ({ m, j: mmed(m, j), u: mmed(m, u) })).filter(x => x.j != null && x.u != null);
  if (!rows.length) return null;
  const word = x => { const d = x.j - x.u, s = spreadOf(x.m, C.S); return Math.abs(d) < s * 0.15 ? `${x.m.label}はほぼ同じ（日本 ${fv(x.m, x.j)}・米国 ${fv(x.m, x.u)}）` : `${x.m.label}は**${d > 0 ? "日本" : "米国"}**が上（日本 ${fv(x.m, x.j)}・米国 ${fv(x.m, x.u)}）`; };
  const html = qaTable(rows, [{ h: "中央値", l: 1, v: x => esc(x.m.label) }, { h: `<i class="dot jp"></i>日本（${j.length.toLocaleString()}社）`, v: x => esc(fv(x.m, x.j)) }, { h: `<i class="dot us"></i>米国（${u.length.toLocaleString()}社）`, v: x => esc(fv(x.m, x.u)) }]);
  return { key: "market", title: "日本と米国で分けると", say: rows.map(word).join("。") + "。", html, q: `日米の${C.label}を比べて`, score: Math.abs(rows[0].j - rows[0].u) / spreadOf(rows[0].m, C.S) * 1.2 };
}
// 取り組みテーマ: 触れている会社と触れていない会社の差（国が混じるときは同じ国の中で比べた差を社数で重みづけ）
function themeGaps(C, met, rows = C.S) {
  const O = C.P.O; if (!O) return [];
  const R = rows.filter(c => O.byId[c.id] && mv(met, c) != null);
  return Object.keys(O.themes).map(t => {
    let w = 0, d = 0, n = 0;
    for (const m of C.mks) {
      const a = R.filter(c => c.market === m && t in O.byId[c.id].t), b = R.filter(c => c.market === m && !(t in O.byId[c.id].t));
      if (a.length < 5 || b.length < 5) continue;
      d += (mmed(met, a) - mmed(met, b)) * a.length; w += a.length; n += a.length;
    }
    const all = R.filter(c => t in O.byId[c.id].t);
    return w ? { t, d: d / w, n, v: mmed(met, all), rows: all } : null;
  }).filter(Boolean);
}
function aTheme(C, met, { low = false } = {}) {
  const g = themeGaps(C, met).filter(x => x.n >= 8).sort((a, b) => b.d - a.d);
  if (g.length < 3) return null;
  const O = C.P.O, sp = spreadOf(met, C.S), up = g.filter(x => x.d > sp * 0.1).slice(0, 3), dn = g.filter(x => x.d < -sp * 0.1).slice(-2).reverse();
  if (!up.length && !dn.length) return null;
  const say = [up.length ? `${listJa(up.map(x => `**「${O.themes[x.t]}」**（+${fdiff(met, x.d)}）`))}に触れている会社は、触れていない会社より${met.label}が高めです。` : "",
    dn.length ? `逆に${listJa(dn.map(x => `「${O.themes[x.t]}」（-${fdiff(met, x.d)}）`))}は低めです。` : ""].filter(Boolean).join("");
  const show = low ? g.slice().reverse() : g;
  const html = barsOf([...show.slice(0, 5), ...show.slice(5).slice(-2)].map(x => ({ label: O.themes[x.t], v: x.d, signed: true, f: `${x.d > 0 ? "+" : "-"}${fdiff(met, x.d)}`,
    q: `${mkPre(C.mks)}${C.scoped ? C.label + "で" : ""}「${O.themes[x.t]}」に取り組む会社の${met.label}は？` })), `テーマに触れている会社と触れていない会社の${met.label}の差${C.mks.length > 1 ? "（同じ国の中で比べた差）" : ""}`, met)
    + `<p class="qa-note">テーマは年次報告書に決まった言葉が出てくるかで判定。「触れている会社はこうだった」という並びで、取り組んだから良くなったとは言えません。</p>`;
  return { key: "theme", title: "取り組みテーマで分けると", say, html, score: Math.max(Math.abs(g[0].d), Math.abs(g.at(-1).d)) / sp * 0.9, gaps: g };
}
// 主力事業ごと
function aBiz(C, met, { low = false } = {}) {
  const O = C.P.O; if (!O) return null;
  const g = [...groupBy(C.S.filter(c => mv(met, c) != null), c => O.byId[c.id]?.main_business?.[0])].filter(([, r]) => r.length >= (C.S.length > 300 ? 10 : 5))
    .map(([k, r]) => ({ k, n: r.length, v: mmed(met, r) })).sort((a, b) => low ? a.v - b.v : b.v - a.v);
  if (g.length < 3) return null;
  const B = O.business_types, sp = spreadOf(met, C.S);
  const say = `主力の事業で見ると、${listJa(g.slice(0, 3).map(x => `**${B[x.k]}**（${fv(met, x.v)}・${x.n}社）`))}が${hiW(met, low)}ほうで、${listJa(g.slice(-2).reverse().map(x => `${B[x.k]}（${fv(met, x.v)}）`))}が反対側です。`;
  const html = barsOf([...g.slice(0, 6), ...(g.length > 8 ? g.slice(-2) : g.slice(6))].map(x => ({ label: B[x.k], v: x.v, q: `${mkPre(C.mks)}${B[x.k]}を営む会社はどう？` })),
    `主力事業ごとの${met.label}（中央値）`, met);
  return { key: "biz", title: "主力の事業で分けると", say, html, score: Math.abs(g[0].v - g.at(-1).v) / sp * 0.8 };
}
// 目立つ会社
function aStand(C, met, { low = false, rows = C.S, n = 8, title } = {}) {
  let r = rows.filter(c => mv(met, c) != null);
  // 小さな会社は数字が跳ねやすいので、会社が多いときは売上1,000億円以上から選ぶ
  const kilo = r.filter(c => yenSize(c) >= 1e11), floor = r.length > 60 && !met.jp_only && met.fmt !== "money" && kilo.length >= 5;
  if (floor) r = kilo;
  r.sort((a, b) => low ? mv(met, a) - mv(met, b) : mv(met, b) - mv(met, a));
  if (r.length < 3) return null;
  const top = r.slice(0, n), to = cmpCur(top);
  const say = `会社で見ると、${nmList(top.slice(0, 3), c => fmtM(met, c, met.fmt === "money" ? to : null))}が${hiW(met, low)}ほうの先頭です${r.length > 20 ? `（${floor ? "売上1,000億円以上の" : ""}${r.length.toLocaleString()}社のうち）` : ""}。`;
  const html = barsOf(top.map(c => ({ c, v: mv(met, c), money: met.fmt === "money", f: fmtM(met, c, met.fmt === "money" ? to : null), q: coQ(c, met) })), `${met.label}が${hiW(met, low)}会社`, met);
  return { key: "stand", title: title || "会社で見ると", say, html, score: 0.6, rows: top };
}
// 足元で流れが変わった会社（通期の伸びと直近の伸びの差）
function aTurn(C) {
  const g = mOf(C.P, "growth"), rc = mOf(C.P, "recent");
  let r = C.S.filter(c => mv(g, c) != null && mv(rc, c) != null);
  if (r.length > 60 && r.filter(c => yenSize(c) >= 1e11).length >= 8) r = r.filter(c => yenSize(c) >= 1e11); // 会社が多いときは売上1,000億円以上から
  if (r.length > 300) r = r.sort((a, b) => yenSize(b) - yenSize(a)).slice(0, 300);
  if (r.length < 6) return null;
  const d = c => mv(rc, c) - mv(g, c), s = r.slice().sort((a, b) => d(b) - d(a));
  const up = s.filter(c => d(c) > 0.05).slice(0, 3), dn = s.filter(c => d(c) < -0.05).slice(-3).reverse();
  if (!up.length && !dn.length) return null;
  const f = c => `通期 ${signPct(mv(g, c))} → 直近 ${signPct(mv(rc, c))}`;
  const say = [up.length ? `足元で勢いが増しているのは${nmList(up, f)}。` : "", dn.length ? `逆にブレーキがかかっているのは${nmList(dn, f)}。` : ""].join("");
  const html = barsOf([...up, ...dn].map(c => ({ c, v: d(c), signed: true, f: `${d(c) > 0 ? "+" : "-"}${fdiff(rc, d(c))}`, q: `${coRef(c)}はなぜ${mv(rc, c) < 0 ? "減収" : d(c) > 0 ? "伸びた" : "伸びが鈍った"}？` })),
    "直近の伸び − 通期の伸び（足元で流れがどちらに変わったか）", rc);
  return { key: "turn", title: "足元で流れが変わった会社", say, html, score: 0.75 };
}
// 規模で分けると（大手・中堅・小型）
function aSize(C, met) {
  if (met.key === "size") return null;
  const r = C.S.filter(c => mv(met, c) != null && yenSize(c)).sort((a, b) => yenSize(b) - yenSize(a));
  if (r.length < 30) return null;
  const k = Math.floor(r.length / 3), parts = [["大きい会社", r.slice(0, k)], ["中くらい", r.slice(k, 2 * k)], ["小さい会社", r.slice(2 * k)]].map(([l, x]) => ({ l, v: mmed(met, x), cut: yenSize(x.at(-1)) }));
  const d = parts[0].v - parts[2].v, sp = spreadOf(met, C.S);
  if (Math.abs(d) < sp * 0.25) return null;
  const mono = (parts[0].v - parts[1].v) * (parts[1].v - parts[2].v) > 0;
  const say = `売上の大きさで3つに分けると、${mono ? `会社が大きいほど${met.label}が${d > 0 ? "高く" : "低く"}なっています` : `${met.label}は大きい会社と小さい会社で差があります`}（${parts.map(p => `${p.l} ${fv(met, p.v)}`).join("・")}）。`;
  const html = barsOf(parts.map((p, i) => ({ label: `${p.l}${i < 2 ? `（売上 ${moneyIn(p.cut, "JPY", "JPY")}以上）` : ""}`, v: p.v })), `売上の規模ごとの${met.label}（中央値）`, met);
  return { key: "size", title: "会社の大きさで分けると", say, html, score: Math.abs(d) / sp * 0.6 };
}
// 売上の集中（上位3社で何割か）
function aConc(C) {
  const r = C.all.filter(c => yenSize(c)).sort((a, b) => yenSize(b) - yenSize(a));
  if (r.length < 6 || !C.scoped) return null;
  const tot = r.reduce((s, c) => s + yenSize(c), 0), t3 = r.slice(0, 3), sh = t3.reduce((s, c) => s + yenSize(c), 0) / tot, to = cmpCur(r.slice(0, 8));
  const say = `売上の合計は約${moneyIn(tot, "JPY", "JPY")}。上位3社（${t3.map(nm).join("・")}）で全体の **${pct(sh)}** を占め、${sh > 0.5 ? "少数の大手に集中しています" : sh > 0.3 ? "大手の存在感が大きい業界です" : "多くの会社に分散しています"}。`;
  const html = barsOf(r.slice(0, 8).map(c => ({ c, v: yenSize(c), money: true, f: moneyIn(c.revenue, c.currency, to), q: coQ(c) })), "売上の大きい会社", SIZE);
  return { key: "conc", title: "誰が大きいか", say, html, score: 0.5 + sh };
}
// 人（日本の有報だけにある数字）
function aPeople(C) {
  const sal = mOf(C.P, "salary"), r = C.S.filter(c => c.market === "jp" && mv(sal, c) != null);
  if (r.length < 5) return null;
  const s = r.slice().sort((a, b) => mv(sal, b) - mv(sal, a)), age = mOf(C.P, "age"), fem = mOf(C.P, "female");
  const say = `日本の${r.length.toLocaleString()}社の平均年収は中央値 **${fv(sal, mmed(sal, r))}**（平均年齢 ${fv(age, mmed(age, r))}、女性管理職比率 ${fv(fem, mmed(fem, r))}）。高いのは${nmList(s.slice(0, 3), c => fv(sal, mv(sal, c)))}です。`;
  const html = barsOf(s.slice(0, 6).map(c => ({ c, v: mv(sal, c), q: coQ(c, sal) })), "平均年収が高い会社（日本）", sal);
  return { key: "people", title: "働く人で見ると", say, html, score: 0.35, q: `${C.scoped ? "日本の" + C.label + "で" : "日本で"}年収が高い会社は？` };
}
// この集まりで目立つテーマ（全体と比べてどれだけ多くの会社が触れているか）
function aLift(C) {
  const O = C.P.O; if (!O || !C.scoped) return null;
  const inS = C.all.filter(c => O.byId[c.id]), ids = new Set(inS.map(c => c.id));
  if (inS.length < 8) return null;
  const mkset = new Set(C.mks), base = O.companies.filter(c => mkset.has(c.mk) && !ids.has(c.id));
  const g = Object.keys(O.themes).map(t => { const a = inS.filter(c => t in O.byId[c.id].t).length / inS.length, b = base.filter(c => t in c.t).length / base.length; return { t, a, b, d: a - b }; })
    .filter(x => x.a >= 0.08).sort((x, y) => y.d - x.d);
  const up = g.filter(x => x.d > 0.04).slice(0, 3);
  if (!up.length) return null;
  const say = `${C.label}がほかの業界より多く語っているのは${listJa(up.map(x => `**「${O.themes[x.t]}」**（${pct(x.a)} の会社が言及、ほかの業界は ${pct(x.b)}）`))}です。`;
  const html = barsOf(g.slice(0, 7).map(x => ({ label: O.themes[x.t], v: x.a, f: `${pct(x.a)}（ほか ${pct(x.b)}）`, q: `${mkPre(C.mks)}${C.label}で「${O.themes[x.t]}」に取り組む会社は？` })),
    "テーマに触れている会社の割合（かっこ内はほかの業界）", { fmt: "pct", key: "lift" });
  return { key: "lift", title: "何を語っている業界か", say, html, score: 0.55 + up[0].d * 2 };
}
// 親子関係（上場している親会社を持つ会社）
function aRel(C, met = mOf(C.P, "margin")) {
  const O = C.P.O; if (!O) return null;
  const R = C.all.filter(c => O.byId[c.id]), kids = R.filter(c => parOf(O, c.id));
  if (kids.length < 3) return null;
  const byP = [...groupBy(kids, c => parOf(O, c.id))].map(([p, r]) => ({ p, r })).filter(x => O.byId[x.p]).sort((a, b) => b.r.length - a.r.length);
  const a = mmed(met, kids), b = mmed(met, R.filter(c => !parOf(O, c.id) && c.market === "jp"));
  const say = `上場している親会社を持つ会社（親子上場）は ${R.length.toLocaleString()}社のうち **${kids.length}社**。親として多いのは${listJa(byP.slice(0, 3).map(x => `**${O.byId[x.p].name}**（${x.r.length}社）`))}。`
    + (a != null && b != null ? `子会社側の${met.label}は ${fv(met, a)}、親を持たない日本の会社は ${fv(met, b)} です。` : "");
  const html = barsOf(byP.slice(0, 8).map(x => ({ label: O.byId[x.p].name, v: x.r.length, f: `${x.r.length}社`, mk: O.byId[x.p].mk, q: `${O.byId[x.p].name}（${x.p.replace(/^(JP|US)_/, "")}）グループはどんな感じ？` })),
    "上場している子会社が多い親会社", { fmt: "people", key: "rel" });
  return { key: "rel", title: "グループ（親子上場）で見ると", say, html, score: 0.45 + Math.min(0.5, kids.length / R.length * 3), kids, byP };
}
// 伸びと儲けの4象限
function aQuad(C) {
  const g = mOf(C.P, "growth"), m = mOf(C.P, "margin"), r = C.S.filter(c => mv(g, c) != null && mv(m, c) != null);
  if (r.length < 12) return null;
  const mg = mmed(g, r), mm = mmed(m, r), q = (a, b) => r.filter(c => (mv(g, c) >= mg) === a && (mv(m, c) >= mm) === b);
  const hh = q(true, true).sort((a, b) => yenSize(b) - yenSize(a)), ll = q(false, false).sort((a, b) => yenSize(b) - yenSize(a));
  const say = `伸びも利益率も${C.label}の真ん中より上の「両方そろった会社」は ${hh.length.toLocaleString()}社（${pct(hh.length / r.length)}）。大きいところでは${nmList(hh.slice(0, 3), c => `${signPct(mv(g, c))}・利益率 ${pct(mv(m, c))}`)}。`
    + (ll.length ? `どちらも下なのは${listJa(ll.slice(0, 3).map(nm))}などです。` : "");
  const html = qaTable(hh.slice(0, 6), [{ h: "両方そろった会社", l: 1, v: coA }, { h: "売上の前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) },
    { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(hh.slice(0, 6))) }]);
  return { key: "quad", title: "伸びと儲けの両方で見ると", say, html, score: 0.5 };
}

// ---------------------------------------------------------------- 組み立て
const pick = (list, n) => { const seen = new Set(); return list.filter(Boolean).filter(a => !seen.has(a.key) && seen.add(a.key)).sort((a, b) => (b.pin || 0) - (a.pin || 0) || b.score - a.score).slice(0, n); };
function angleHTML(angles, { details, note } = {}) {
  const fm = t => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
  return `<div class="angs">${angles.map((a, i) => `<section class="ang"><h4><span class="ang-n">角度${i + 1}</span>${esc(a.title)}</h4><p>${fm(a.say)}</p>${a.html || ""}
    ${a.q ? `<button type="button" class="ang-q" data-q="${esc(a.q)}">${esc(a.q)}</button>` : ""}</section>`).join("")}</div>`
    + `<p class="qa-note">グラフの棒を押すと、そこを掘り下げる質問をします。${note || ""}</p>`
    + (details ? `<details class="ang-more"><summary>${esc(details.label)}</summary>${details.html}</details>` : "");
}
const baseNote = C => `${C.cut ? "会社が多いので売上100億円以上の会社に絞り、" : ""}各社の直近の通期決算を中央値（真ん中の会社の値）で比べています。`
  + (C.S.some(c => c.market === "us") ? "利益率は日米とも税引前でそろえています。" : "") + (C.x.notes.length ? C.x.notes.join("") : "");
const head = (C, s) => (C.x.notes.length ? C.x.notes[0] + "\n\n" : "") + s;

// 質問に合う会社の集まり
async function makeCtx(P, sc, mks, x) {
  const O = P.O, pass = c => mks.includes(c.market) && c.revenue != null;
  // 重点38社は業種が gc/home/plant になっているので、東証33業種のコードにそろえる
  const seen = new Set(), base = (await scopeRows(sc, P)).filter(c => pass(c) && !seen.has(c.id) && seen.add(c.id)).map(c => P.U.sectors[c.sector] ? c : { ...c, sector: UMAP[c.id]?.[4] || "2050" });
  const themed = P.themes.length || P.biz.length ? base.filter(c => { const n = O?.byId[c.id]; return n && P.themes.every(t => t in n.t) && P.biz.every(b => n.business.includes(b)); }) : base;
  const cut = themed.length > 60, S = cut ? themed.filter(isBig) : themed;
  const scoped = sc.kind === "group" || sc.kind === "sector";
  const tl = [...P.themes.map(t => `「${O.themes[t]}」に触れている会社`), ...P.biz.map(b => `${O.business_types[b]}を営む会社`)].join("・");
  const scLabel = scoped ? scopeLabel(sc, P) : "";
  return { P, x, sc, mks: mks.filter(m => S.some(c => c.market === m)), S, all: themed, base: cut ? base.filter(isBig) : base, cut, scoped,
    label: tl ? (scLabel ? `${scLabel}のうち${tl}` : tl) : scLabel || "上場企業", scLabel, themedBy: tl };
}

// ---------------------------------------------------------------- 答え: どの業界が〜？
function ansSectorDim(C, met) {
  const low = C.P.low, main = aSector(C, met, { low });
  if (!main) return null;
  const U = C.P.U.sectors, tops = main.top.map(({ m, g }) => `${mkt(m)}は**${U[g[0].k]}**（${fv(met, g[0].v)}）や**${U[g[1].k]}**`);
  const a = head(C, `${met.label}で見ると、${C.themedBy ? C.themedBy + "の中で" : ""}いま${hiW(met, low)}業界は、${tops.join("、")}です${met.jp_only ? "（米国の年次報告書には無い数字なので、日本だけで見ています）" : ""}。業種のほかに、いくつかの切り口でも見てみました。`);
  const angles = [{ ...main, pin: 2 }, ...pick([aMarket(C, met), aTheme(C, met, { low }), aBiz(C, met, { low }), aSize(C, met), aStand(C, met, { low }), met.key === "growth" ? aTurn(C) : null], 3)];
  const t1 = main.top[0];
  return { a, html: angleHTML(angles, { note: baseNote(C) }),
    chips: [`${mkt(t1.m)}の${U[t1.g[0].k]}はどう？`, met.key === "growth" ? "どの業界が儲かってる？" : "どの業界が伸びてる？", "どのテーマが伸びてる？"] };
}
// ---------------------------------------------------------------- 答え: どのテーマが〜？
function ansThemeDim(C, met) {
  const O = C.P.O, R = C.S.filter(c => O?.byId[c.id]);
  if (R.length < 10) return null;
  const cnt = Object.keys(O.themes).map(t => ({ t, n: R.filter(c => t in O.byId[c.id].t).length })).sort((a, b) => b.n - a.n);
  const gaps = themeGaps(C, met).filter(x => x.n >= 8).sort((a, b) => b.d - a.d);
  const th = aTheme(C, met), other = mOf(C.P, met.key === "growth" ? "margin" : "growth"), th2 = aTheme(C, other);
  const byMk = C.mks.length > 1 ? (() => {
    const sh = (t, m) => { const r = R.filter(c => c.market === m); return r.filter(c => t in O.byId[c.id].t).length / r.length; };
    const g = cnt.map(x => ({ t: x.t, j: sh(x.t, "jp"), u: sh(x.t, "us") })).sort((a, b) => (b.j - b.u) - (a.j - a.u));
    return { key: "mk", title: "日本と米国で語るテーマの違い", score: 0.8,
      say: `日本の会社のほうがよく触れるのは${listJa(g.slice(0, 2).map(x => `**「${O.themes[x.t]}」**（日本 ${pct(x.j)}・米国 ${pct(x.u)}）`))}、米国の会社のほうが多いのは${listJa(g.slice(-2).reverse().map(x => `**「${O.themes[x.t]}」**（米国 ${pct(x.u)}・日本 ${pct(x.j)}）`))}です。`,
      html: qaTable([...g.slice(0, 3), ...g.slice(-3)], [{ h: "テーマ", l: 1, v: x => esc(O.themes[x.t]) }, { h: '<i class="dot jp"></i>日本', v: x => pct(x.j) }, { h: '<i class="dot us"></i>米国', v: x => pct(x.u) }]) };
  })() : null;
  const count = { key: "count", title: "どのテーマが多く語られているか", pin: 2, score: 1,
    say: `${C.scoped ? C.label + "の" : ""}${R.length.toLocaleString()}社のうち、いちばん多くの会社が触れているのは${listJa(cnt.slice(0, 3).map(x => `**「${O.themes[x.t]}」**（${x.n.toLocaleString()}社）`))}です。`,
    html: barsOf(cnt.slice(0, 8).map(x => ({ label: O.themes[x.t], v: x.n, f: x.n.toLocaleString() + "社", q: `${mkPre(C.mks)}${C.scoped ? C.label + "で" : ""}「${O.themes[x.t]}」に取り組む会社は？` })), "テーマに触れている会社の数", { fmt: "people", key: "count" }) };
  const best = gaps[0];
  const a = head(C, `年次報告書でいちばん多く語られているテーマは**「${O.themes[cnt[0].t]}」**です。`
    + (best && best.d > 0 ? `ただし数字と結びつけて見ると、${met.label}がいちばん高いのは**「${O.themes[best.t]}」**に触れている会社でした。` : "") + "多さ・数字との関係・国の違いの順に見てみます。");
  const angles = pick([count, th && { ...th, title: `${met.label}と結びつけると`, pin: 1 }, th2 && { ...th2, title: `${other.label}と結びつけると` }, byMk], 4);
  return { a, html: angleHTML(angles, { note: baseNote(C) }),
    chips: [best ? `「${O.themes[best.t]}」に取り組む会社で伸びているのは？` : "", `どの業界が「${O.themes[cnt[0].t]}」に取り組んでいる？`, "どの業界が元気？"].filter(Boolean) };
}
// ---------------------------------------------------------------- 答え: テーマ・事業 ×（伸びてる？儲かる？）
function ansThemed(C, met, list, bySector) {
  const P = C.P, O = P.O, low = P.low, T = C.S, B = C.base.filter(c => !T.includes(c));
  if (T.length < 3) return null;
  // 触れている会社と触れていない会社（同じ国の中で比べる）
  const per = C.mks.map(m => { const a = T.filter(c => c.market === m), b = B.filter(c => c.market === m); return { m, n: a.length, a: mmed(met, a), b: mmed(met, b) }; }).filter(x => x.a != null && x.b != null && x.n >= 3);
  const sp = spreadOf(met, C.base), verdict = per.map(x => { const d = x.a - x.b; return `${C.mks.length > 1 ? mkt(x.m) + "では" : ""}${Math.abs(d) < sp * 0.15 ? "ほとんど差がありません" : d > 0 ? `**${fdiff(met, d)}高く**なっています` : `**${fdiff(met, d)}低く**なっています`}（${fv(met, x.a)} と ${fv(met, x.b)}）。`; }).join("");
  const who = mkPre(C.mks) + C.themedBy;
  const cmp = per.length ? { key: "cmp", pin: 3, score: 2, title: "そうでない会社と比べると",
    say: `${who}の${met.label}を、そうでない会社と比べると、${verdict}`,
    html: barsOf(per.flatMap(x => [{ label: `${mkt(x.m)}・該当する ${x.n.toLocaleString()}社`, v: x.a, mk: x.m }, { label: `${mkt(x.m)}・そうでない会社`, v: x.b }]), `${met.label}（中央値）`, met) } : null;
  // 業種ごと: どの業種に多いか、業種の中でも差があるか
  const bySec = [...groupBy(T, c => c.sector)].map(([k, r]) => { const all = C.base.filter(c => c.sector === k), rest = all.filter(c => !r.includes(c));
    return { k, n: r.length, sh: r.length / all.length, a: mmed(met, r), b: rest.length >= 3 ? mmed(met, rest) : null }; }).filter(x => x.n >= 3).sort((a, b) => b.sh - a.sh || b.n - a.n);
  const win = bySec.filter(x => x.b != null && x.a != null), up = win.filter(x => x.a > x.b);
  const U = P.U.sectors;
  const sec = bySec.length >= 3 ? { key: "sector", score: 1.2, pin: bySector ? 4 : 0, title: "どの業種に多いか",
    say: `割合が高いのは${listJa(bySec.slice(0, 3).map(x => `**${U[x.k]}**（その業種の ${pct(x.sh)}・${x.n}社）`))}。少ないのは${listJa(bySec.slice(-2).reverse().map(x => `${U[x.k]}（${pct(x.sh)}）`))}。`
      + (win.length >= 4 ? `同じ業種の中で比べても、${win.length}業種のうち ${up.length}業種で、該当する会社のほうが${met.label}が高くなっています${up.length > win.length * 0.65 ? "（業種が違うせいだけではなさそうです）" : up.length < win.length * 0.35 ? "（業種をそろえると逆の結果です）" : "（業種によってまちまちです）"}。` : ""),
    html: barsOf(bySec.slice(0, 8).map(x => ({ label: U[x.k], v: x.sh, f: `${pct(x.sh)}（${x.n}社）`, q: `${mkPre(C.mks)}${U[x.k]}で${C.themedBy.replace(/会社$/, "")}会社は？` })), "該当する会社の割合（業種ごと）", { fmt: "pct", key: "n" }) } : null;
  const lw = low && !bySector, stand = aStand(C, met, { low: lw, rows: T.filter(isBig), title: `その中で${hiW(met, lw)}会社` });
  const lead = bySector && sec ? `${who}の割合がいちばん高い業界は**${U[bySec[0].k]}**（${pct(bySec[0].sh)}）、次いで**${U[bySec[1].k]}**（${pct(bySec[1].sh)}）です。全体では ${T.length.toLocaleString()}社が該当します。`
    : per.length ? `${who}の${met.label}を、そうでない会社と比べると、${verdict}` : `${who}は ${T.length.toLocaleString()}社あります。`;
  const a = head(C, lead + (stand && !bySector ? `その中で${hiW(met, lw)}のは${nmList(stand.rows.slice(0, 3))}です。` : ""));
  const other = mOf(P, met.key === "growth" ? "margin" : "growth"), Cx = { ...C, S: T };
  const angles = pick([cmp, stand && { ...stand, pin: 2, score: 1.5 }, sec, aMarket(Cx, met), aQuad(Cx), aTurn(Cx), aSize(Cx, met)], 4);
  const tname = C.themedBy.replace(/会社$/, "");
  return { a, html: angleHTML(angles, { note: baseNote(C) + "テーマ・事業は年次報告書の言葉から自動で判定しており、力の入れ具合までは測れません。", details: list ? { label: "該当する会社の一覧と原文の引用を見る", html: `<div class="ang-pre">${fmtAnswer(list.a)}</div>${list.html || ""}` } : null }),
    chips: [`${mkPre(C.mks)}${tname}会社の${other.label}は？`, bySector ? "" : `${mkPre(C.mks)}${tname}会社が多い業界は？`, C.mks.length > 1 ? `日本の${tname}会社は？` : ""].filter(Boolean) };
}
// ---------------------------------------------------------------- 答え: 業界ってどうなの？
function ansPulse(C, ov) {
  const P = C.P, g = mOf(P, "growth"), rc = mOf(P, "recent"), mg = mOf(P, "margin"), low = P.low;
  if (C.S.length < 3) return null;
  const pulse = C.mks.map(m => {
    const r = C.S.filter(c => c.market === m), a = mmed(g, r), b = mmed(rc, r), up = r.filter(c => c.rev_growth > 0).length, n = r.filter(c => c.rev_growth != null).length;
    const turn = b == null || a == null ? "" : b > a + 0.02 ? (a < 0 && b > 0 ? "、足元は持ち直しています" : "、足元はさらに勢いが増しています") : b < a - 0.02 ? (b < 0 ? "、足元は減収に転じています" : "、足元はやや鈍っています") : "、足元も同じ流れです";
    return { m, a, b, s: `${mkt(m)}は売上が前期比 **${signPct(a)}**（${!n ? "—" : up / n >= 0.95 ? "ほぼすべて" : up / n < 0.05 ? "ほとんどの会社が減収" : Math.round(up / n * 10) + "割"}${n && up / n >= 0.05 ? "の会社が増収" : ""}）${b != null ? `、直近は ${signPct(b)}` : ""}${turn}。利益率は ${pct(mmed(mg, r))}` };
  }).filter(x => x.a != null);
  if (!pulse.length) return null;
  const tone = median(pulse.map(x => x.a)), word = tone > 0.08 ? "勢いがあります" : tone > 0.03 ? "堅調です" : tone > 0 ? "ゆるやかに伸びています" : tone > -0.03 ? "足踏みしています" : "縮んでいます";
  const a = head(C, `${C.label}は、全体として**${word}**。${pulse.map(x => x.s).join("。\n")}。\n数字の全体像のほかに、誰が引っぱっているか・何を語っているか・どんなつながりがあるかも見てみました。`);
  const met = C.x.mood === "stable" ? mOf(P, "equity") : g;
  const angles = pick([aStand(C, met, { low }) && { ...aStand(C, met, { low }), pin: 1, title: low ? "苦しい会社" : "引っぱっている会社" }, aTurn(C), aSector(C, met, { low }), aBiz(C, met, { low }), aMarket(C, met), aLift(C), aConc(C), aRel(C), aTheme(C, met), aPeople(C), aSize(C, mg), aQuad(C)], 5);
  return { a, html: angleHTML(angles, { note: baseNote(C), details: ov?.html ? { label: "数字を表でまとめて見る", html: `<div class="ang-pre">${fmtAnswer(ov.a)}</div>${ov.html}` } : null }),
    chips: [`${mkPre(C.mks)}${C.label}で利益率が高いのは？`, C.scoped ? `${C.label}のDXは？` : "どの業界が元気？", C.mks.length > 1 ? `日本の${C.label}はどう？` : `日米の${C.label}を比べて`] };
}
// ---------------------------------------------------------------- 答え: 日本と米国、どっちが〜？
function ansVersus(C, met, cmp) {
  const mk = aMarket(C, met);
  if (!mk) return null;
  const U = C.P.U.sectors, side = (r, m) => r.filter(c => c.market === m);
  const g = [...groupBy(C.S.filter(c => mv(met, c) != null), c => c.sector)].map(([k, r]) => ({ k, j: side(r, "jp"), u: side(r, "us") })).filter(x => x.j.length >= 5 && x.u.length >= 5)
    .map(x => ({ k: x.k, j: mmed(met, x.j), u: mmed(met, x.u) })).map(x => ({ ...x, d: x.j - x.u })).sort((a, b) => b.d - a.d);
  const jw = g.filter(x => x.d > 0), uw = g.filter(x => x.d < 0).reverse();
  const sec = g.length >= 4 ? { key: "sector", pin: 1, score: 1.5, title: "業種ごとに比べると",
    say: `同じ業種どうしで比べられる ${g.length}業種のうち、**日本が上なのは ${jw.length}業種、米国が上なのは ${uw.length}業種**です。`
      + (jw.length ? `日本のほうが${hiW(met)}のは${listJa(jw.slice(0, 3).map(x => `**${U[x.k]}**（日本 ${fv(met, x.j)}・米国 ${fv(met, x.u)}）`))}。` : "") + (uw.length ? `米国のほうが${hiW(met)}のは${listJa(uw.slice(0, 3).map(x => `**${U[x.k]}**（米国 ${fv(met, x.u)}・日本 ${fv(met, x.j)}）`))}。` : ""),
    html: barsOf([...jw.slice(0, 4), ...uw.slice(0, 4).reverse()].map(x => ({ label: U[x.k], v: x.d, signed: true, mk: x.d > 0 ? "jp" : "us", f: `${x.d > 0 ? "日本" : "米国"} +${fdiff(met, x.d)}`, q: `日米の${U[x.k]}を比べて` })),
      `${met.label}の差（右に伸びるほど日本が上、左は米国が上）`, met) } : null;
  const tops = ["jp", "us"].map(m => aStand({ ...C, S: side(C.S, m) }, met, { n: 5 })).filter(Boolean);
  const stand = tops.length === 2 ? { key: "stand", score: 1, title: "それぞれの国の先頭", say: `日本は${nmList(tops[0].rows.slice(0, 3), c => fmtM(met, c))}、米国は${nmList(tops[1].rows.slice(0, 3), c => fmtM(met, c))}です。`, html: tops.map(t => t.html).join("") } : null;
  const d = mmed(met, side(C.S, "jp")) - mmed(met, side(C.S, "us")), sp = spreadOf(met, C.S), near = Math.abs(d) < sp * 0.15;
  const a = head(C, `${C.scoped ? C.label + "の" : ""}${met.label}を真ん中の会社どうしで比べると、${near ? "日本と米国は**ほぼ同じ**です" : `**${d > 0 ? "日本" : "米国"}のほうが${fdiff(met, d)}${met.key === "size" ? "大きく" : "高く"}**なっています`}`
    + `（日本 ${fv(met, mmed(met, side(C.S, "jp")))}・米国 ${fv(met, mmed(met, side(C.S, "us")))}）。` + (sec ? `ただ、業種ごとに見ると勝ち負けは分かれます。` : ""));
  return { a, html: angleHTML(pick([{ ...mk, pin: 2, title: "全体で比べると", q: null }, sec, stand, aSize(C, met), aTheme(C, met)], 4),
      { note: baseNote(C), details: cmp?.html ? { label: "これまでの比較表を見る", html: cmp.html } : null }),
    chips: [sec && jw[0] ? `日米の${U[jw[0].k]}を比べて` : "", `どの業界が${met.key === "growth" ? "元気" : "儲かってる"}？`, met.key === "margin" ? `日本とアメリカ、どっちが伸びてる？` : `日本とアメリカ、どっちが儲かってる？`].filter(Boolean) };
}
// ---------------------------------------------------------------- 答え: 条件を2つ以上（年収が高くて伸びている、など）
function ansMulti(C, mets) {
  const P = C.P, mks = mets.reduce((a, m) => jpOnly(m, a), C.mks), R = C.S.filter(c => mks.includes(c.market) && mets.every(m => mv(m, c) != null));
  if (R.length < 8) return null;
  // それぞれの指標で上位3割に入る会社
  const rk = mets.map(m => { const s = R.slice().sort((a, b) => mv(m, b) - mv(m, a)); return new Map(s.map((c, i) => [c.id, i / s.length])); });
  const hit = R.filter(c => rk.every(r => r.get(c.id) < 0.3)).sort((a, b) => rk.reduce((s, r) => s + r.get(a.id), 0) - rk.reduce((s, r) => s + r.get(b.id), 0));
  if (!hit.length) return null;
  const f = c => mets.map(m => `${m.label} ${fmtM(m, c)}`).join("・");
  const U = P.U.sectors, bs = [...groupBy(hit, c => c.sector)].map(([k, r]) => ({ k, n: r.length, sh: r.length / R.filter(c => c.sector === k).length })).sort((a, b) => b.n - a.n);
  const jpNote = mks.length < C.mks.length ? "米国の年次報告書には無い数字が入っているので、日本の会社だけで見ています。" : "";
  const main = { key: "hit", pin: 3, score: 2, title: "両方そろっている会社", say: `先頭は${nmList(hit.slice(0, 3), f)}です。`,
    html: qaTable(hit.slice(0, 12), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(U[c.sector] || "") }, ...mets.map(m => ({ h: esc(m.label), v: c => esc(fmtM(m, c, m.fmt === "money" ? cmpCur(hit) : null)) })), { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(hit)) }]) };
  const sec = bs.length >= 3 ? { key: "sector", score: 1.2, title: "どの業種に多いか", say: `業種では${listJa(bs.slice(0, 3).map(x => `**${U[x.k]}**（${x.n}社）`))}に多く見つかります。`,
    html: barsOf(bs.slice(0, 7).map(x => ({ label: U[x.k], v: x.n, f: `${x.n}社`, q: `${mkPre(mks)}${U[x.k]}で${mets[0].label}が高い会社は？` })), "両方そろっている会社の数（業種ごと）", { fmt: "people", key: "n" }) } : null;
  // 2つの指標は連れ立って動くか（順位の相関）
  const [r0, r1] = rk, n = R.length, mean = 0.5 - 0.5 / n; let sxy = 0, sxx = 0;
  R.forEach(c => { const x = r0.get(c.id) - mean, y = r1.get(c.id) - mean; sxy += x * y; sxx += x * x; });
  const rho = sxy / sxx, link = { key: "link", score: 1, title: `${mets[0].label}と${mets[1].label}は連れ立つか`,
    say: `${R.length.toLocaleString()}社で見ると、${mets[0].label}が高い会社ほど${mets[1].label}も${rho > 0.3 ? "高い傾向がはっきりあります" : rho > 0.1 ? "やや高い傾向があります" : rho > -0.1 ? "高いとは言えず、ほぼ無関係です" : "むしろ低い傾向があります"}（順位の相関 ${rho.toFixed(2)}）。${Math.abs(rho) < 0.1 ? "だからこそ、両方そろう会社は限られます。" : ""}` };
  const Cx = { ...C, S: hit, mks };
  const a = head(C, `${mets.map(m => m.label).join("と")}が、${mets.length > 2 ? "どれも" : "どちらも"}上位3割に入る会社は、${mkPre(mks)}${C.scoped ? C.label + "の" : ""}${R.length.toLocaleString()}社のうち **${hit.length.toLocaleString()}社**です。${jpNote}`);
  return { a, html: angleHTML(pick([main, sec, link, aSize({ ...C, S: R, mks }, mets[0]), aQuad(Cx)], 4), { note: baseNote(C) }),
    chips: [`${mkPre(mks)}${C.scoped ? C.label + "で" : ""}${mets[0].label}が高い会社は？`, `どの業界が${mets[1].label}が高い？`] };
}
// ---------------------------------------------------------------- 答え: 親子上場・グループ
function ansRelations(C) {
  const P = C.P, O = P.O, rel = aRel(C);
  if (!rel) return { a: `${C.label}では、上場している親会社を持つ会社（親子上場）は見つかりませんでした。親子の関係は、有価証券報告書の「関係会社の状況」と社名の一致から拾っています。`, chips: ["親子上場はどのくらいある？"] };
  const U = P.U.sectors, R = C.all.filter(c => O.byId[c.id]), kids = rel.kids;
  const bs = [...groupBy(kids, c => c.sector)].map(([k, r]) => ({ k, n: r.length, sh: r.length / R.filter(c => c.sector === k).length })).filter(x => x.n >= 2).sort((a, b) => b.sh - a.sh);
  const sec = bs.length >= 3 ? { key: "sector", score: 1.2, title: "どの業種に多いか", say: `割合が高いのは${listJa(bs.slice(0, 3).map(x => `**${U[x.k]}**（${x.n}社・${pct(x.sh)}）`))}です。`,
    html: barsOf(bs.slice(0, 7).map(x => ({ label: U[x.k], v: x.sh, f: `${pct(x.sh)}（${x.n}社）`, q: `${U[x.k]}の親子上場は？` })), "上場している親会社を持つ会社の割合（業種ごと）", { fmt: "pct", key: "n" }) } : null;
  // 親より稼ぐ子
  const m = mOf(P, "margin"), by = Object.fromEntries(C.all.map(c => [c.id, c]));
  const out = kids.map(c => ({ c, p: by[parOf(O, c.id)] })).filter(x => x.p && mv(m, x.c) != null && mv(m, x.p) != null && isBig(x.c))
    .map(x => ({ ...x, d: mv(m, x.c) - mv(m, x.p) })).sort((a, b) => b.d - a.d);
  const beat = out.filter(x => x.d > 0);
  const over = out.length >= 5 ? { key: "over", score: 1.4, title: "親より稼ぐ子会社",
    say: `親会社と利益率を比べられる ${out.length}組のうち、**${beat.length}組は子会社のほうが利益率が高く**なっています。差が大きいのは${listJa(beat.slice(0, 3).map(x => `**${nm(x.c)}**（${pct(mv(m, x.c))}、親の${nm(x.p)}は ${pct(mv(m, x.p))}）`))}です。`,
    html: barsOf(beat.slice(0, 7).map(x => ({ c: x.c, v: x.d, signed: true, f: `+${fdiff(m, x.d)}`, q: `${coRef(x.c)}の親会社は？` })), "利益率の差（子会社 − 親会社）", m) } : null;
  const big = kids.filter(c => yenSize(c)).sort((a, b) => yenSize(b) - yenSize(a));
  const size = { key: "big", score: 0.9, title: "大きな上場子会社", say: `売上が大きいのは${listJa(big.slice(0, 4).map(c => `**${nm(c)}**（親は${O.byId[parOf(O, c.id)]?.name || "—"}）`))}です。`,
    html: barsOf(big.slice(0, 7).map(c => ({ c, v: yenSize(c), money: true, f: moneyIn(c.revenue, c.currency, "JPY"), q: `${coRef(c)}の株主構成は？` })), "売上が大きい上場子会社", SIZE) };
  const a = head(C, `${C.scoped ? C.label + "では、" : "データにある"}${R.length.toLocaleString()}社のうち、上場している親会社を持つ会社（いわゆる親子上場）は **${kids.length}社（${pct(kids.length / R.length)}）**です。`
    + `いちばん多くの上場子会社を持つのは**${O.byId[rel.byP[0].p].name}**（${rel.byP[0].r.length}社）でした。`);
  return { a, html: angleHTML(pick([{ ...rel, pin: 2, title: "どのグループに多いか" }, over, sec, size], 4),
    { note: "親子の関係は、有価証券報告書の「関係会社の状況」に出てくる社名が、ほかの上場会社の社名と完全に一致したものだけを数えています（主に日本）。拾いもれがあります。" }),
    chips: [`${O.byId[rel.byP[0].p].name}（${rel.byP[0].p.replace(/^(JP|US)_/, "")}）グループはどんな感じ？`, bs[0] ? `${U[bs[0].k]}の親子上場は？` : "", "どの業界が元気？"].filter(Boolean) };
}
// ---------------------------------------------------------------- 答え: 〇〇グループってどんな感じ？
async function ansGroup(c, P) {
  const O = P.O, ids = kidsOf(O, c.id);
  if (ids.length < 2) return null;
  const kids = (await rowsOf(ids)).filter(k => k.revenue != null), m = mOf(P, "margin"), g = mOf(P, "growth"), U = P.U.sectors;
  if (kids.length < 2) return null;
  const C = { P, x: { notes: [] }, mks: [c.market], S: kids, all: kids, label: `${nm(c)}グループの上場会社`, scoped: false };
  const tot = kids.reduce((s, k) => s + (yenSize(k) || 0), 0), bs = [...groupBy(kids, k => k.sector)].map(([k, r]) => ({ k, n: r.length })).sort((a, b) => b.n - a.n);
  const beat = kids.filter(k => mv(m, k) != null && mv(m, c) != null && mv(m, k) > mv(m, c));
  const pm = { key: "margin", pin: 2, score: 2, title: "親と比べた稼ぐ力",
    say: `${nm(c)}の利益率は ${pct(mv(m, c))}。上場している子会社・関連会社 ${kids.length}社の中央値は ${pct(mmed(m, kids))} で、${beat.length ? `${nmList(beat.sort((a, b) => mv(m, b) - mv(m, a)).slice(0, 3), k => pct(mv(m, k)))}${beat.length > 3 ? `など ${beat.length}社` : ""}は親を上回っています` : "親を上回る会社はありません"}。`,
    html: barsOf([c, ...kids].filter(k => mv(m, k) != null).sort((a, b) => mv(m, b) - mv(m, a)).slice(0, 12).map(k => ({ c: k, v: mv(m, k), me: k.id === c.id, q: k.id === c.id ? null : coQ(k, m) })), "利益率（太字が親会社）", m) };
  const spread = bs.length >= 2 ? { key: "sector", score: 1.2, title: "どんな業種に広がっているか", say: `${bs.length}つの業種にまたがっています（${listJa(bs.slice(0, 4).map(x => `${U[x.k]} ${x.n}社`))}）。売上を単純に足すと約${moneyIn(tot, "JPY", "JPY")}で、${nm(c)}の連結売上（${moneyIn(c.revenue, c.currency, "JPY")}）の ${pct(tot / yenSize(c))} にあたります（連結の内側の取引を含むので目安です）。` } : null;
  const a = `**${nm(c)}グループ**には、上場している子会社・関連会社が **${kids.length}社**あります（${listJa(kids.sort((a, b) => yenSize(b) - yenSize(a)).slice(0, 5).map(nm))}${kids.length > 5 ? " など" : ""}）。親と比べた稼ぐ力、業種の広がり、勢いの順に見てみました。`;
  return { a, html: angleHTML(pick([pm, spread, aStand(C, g) && { ...aStand(C, g), title: "グループの中で伸びている会社", score: 1 }, aTurn(C), aPeople(C)], 4),
      { note: "グループの会社は、有価証券報告書の「関係会社の状況」に出てくる社名がほかの上場会社と一致したものです。上場していない子会社は入っていません。" }) + more(`#rel=grp:${c.id}`, `${nm(c)}グループの上場会社を並べる`),
    chips: [`${nm(c)}の子会社・グループ会社は？`, `${nm(c)}の株主構成は？`, "親子上場はどのくらいある？"] };
}
// ---------------------------------------------------------------- 答え: 面白い会社ある？
function ansDiscover(C) {
  const P = C.P, O = P.O, g = mOf(P, "growth"), m = mOf(P, "margin"), sal = mOf(P, "salary"), rc = mOf(P, "recent");
  const R = C.S, card = (key, title, rows, f, say, q) => rows.length >= 2 ? { key, title, score: 1, say: `${say}${nmList(rows.slice(0, 4), f)}。`,
    html: qaTable(rows.slice(0, 5), [{ h: "会社", l: 1, v: coA }, { h: "業種", l: 1, v: c => esc(P.U.sectors[c.sector] || "") }, { h: "売上の前期比", v: c => `<span class="${cls(c.rev_growth)}">${signPct(c.rev_growth)}</span>` }, { h: "利益率", v: c => pct(margin(c)) }, { h: "売上", v: c => moneyCell(c.revenue, c.currency, cmpCur(rows.slice(0, 5))) }]), q } : null;
  const bySize = (a, b) => yenSize(b) - yenSize(a), kilo = c => yenSize(c) >= 1e11;
  const both = R.filter(c => mv(g, c) > 0.2 && mv(m, c) > 0.2 && kilo(c)).sort(bySize);
  const accel = R.filter(c => kilo(c) && mv(g, c) != null && mv(rc, c) != null && mv(g, c) < 0.05 && mv(rc, c) > 0.15).sort((a, b) => mv(rc, b) - mv(rc, a));
  const hidden = R.filter(c => c.market === "jp" && mv(sal, c) > 1.0e7 && yenSize(c) < 1e11).sort((a, b) => mv(sal, b) - mv(sal, a));
  const wide = R.filter(c => O?.byId[c.id]).map(c => ({ c, n: Object.keys(O.byId[c.id].t).length })).filter(x => x.n >= 7).sort((a, b) => b.n - a.n || bySize(a.c, b.c)).map(x => x.c);
  const by = Object.fromEntries(R.map(c => [c.id, c]));
  const pr = c => by[parOf(O, c.id)];
  const kid = R.filter(c => pr(c) && mv(m, c) != null && mv(m, pr(c)) != null && mv(m, c) > mv(m, pr(c)) + 0.08).sort((a, b) => mv(m, b) - mv(m, a));
  const angles = [
    card("both", "伸びも利益率も20%を超える大きな会社", both, c => `${signPct(mv(g, c))}・利益率 ${pct(mv(m, c))}`, `売上1,000億円以上で両方そろうのは ${both.length}社だけ。`, `${mkPre(C.mks)}${C.scoped ? C.label + "で" : ""}伸びていて利益率も高い会社は？`),
    card("accel", "足元で急に動き出した会社", accel, c => `通期 ${signPct(mv(g, c))} → 直近 ${signPct(mv(rc, c))}`, "通期はほぼ横ばい以下だったのに、直近の決算で15%以上伸びている会社です。"),
    card("kid", "親会社よりずっと稼ぐ上場子会社", kid, c => `${pct(mv(m, c))}、親の${nm(pr(c))}は ${pct(mv(m, pr(c)))}`, "利益率が親を8ポイント以上上回る会社です。", "親子上場はどのくらいある？"),
    card("hidden", "小さいのに年収が高い日本の会社", hidden, c => `平均年収 ${fv(sal, mv(sal, c))}`, "売上1,000億円未満で、平均年収が1,000万円を超える会社です。", "日本で年収が高くて伸びている会社は？"),
    card("wide", "取り組みの幅が広い会社", wide, c => `${Object.keys(O.byId[c.id].t).length}テーマ`, "年次報告書で7つ以上のテーマ（AI・脱炭素・自動化など）に触れている会社です。", "どのテーマが伸びてる？"),
  ].filter(Boolean);
  if (!angles.length) return null;
  const a = head(C, `「面白い」の決め方はいろいろあるので、${C.scoped ? C.label + "の" : ""}${R.length.toLocaleString()}社のデータから、**ふつうと違う動きをしている会社**を${angles.length}つの見方で拾いました。気になるところを押すと、そこから掘れます。`);
  return { a, html: angleHTML(angles, { note: baseNote(C) }), chips: ["どの業界が元気？", "どのテーマが伸びてる？", "親子上場はどのくらいある？"] };
}

// ---------------------------------------------------------------- 入口（ask.js の answerQuestion から呼ぶ）
// 返り値が null のときは、これまでどおりの答え方（1つの表）に任せる
async function multiAngle(P, sc, mks, old) {
  const x = P.x, C = await makeCtx(P, sc, mks, x);
  if (!C.mks.length) return null;
  const moodMet = x.mood && MOOD_MET[x.mood] ? mOf(P, MOOD_MET[x.mood]) : null, met = P.met[0] || moodMet || mOf(P, "growth");
  const themed = P.themes.length || P.biz.length;
  if (x.rel && !themed) return ansRelations(C);
  if (x.dim === "theme" && !P.themes.length) return ansThemeDim(C, met);
  if (x.dim === "sector" && !C.scoped && !themed) { const r = ansSectorDim(C, met); if (r) return r; }
  if (x.dim === "biz" && !P.biz.length) { const b = aBiz(C, met, { low: P.low }); if (b) return { a: head(C, `${C.label}を主力の事業で分けて、${met.label}を比べました。`), html: angleHTML(pick([{ ...b, pin: 2 }, aSector(C, met), aMarket(C, met), aTheme(C, met), aStand(C, met)], 4), { note: baseNote(C) }), chips: ["どの業界が元気？", "どのテーマが伸びてる？"] }; }
  if (x.disc && !themed && !P.met.length) return ansDiscover(C);
  if (themed) return ansThemed(C, P.met[0] || (x.dim === "sector" ? null : moodMet) || mOf(P, "growth"), old.themes ? await old.themes() : null, x.dim === "sector");
  if (P.met.length >= 2 && !P.cmp) return ansMulti(C, P.met.slice(0, 3));
  if (P.both || (P.cmp && !P.markets.length)) return C.mks.length === 2 ? ansVersus(C, P.met[0] || moodMet || mOf(P, "margin"), old.compare()) : null;
  if (P.met.length === 1 && !P.overview && !x.mood) {
    // 「〜が高い会社は？」: これまでの順位の答えに、業種・国・テーマの角度を足す
    const r = old.rank(P.met[0]), m = P.met[0], angles = pick([aSector(C, m, { low: P.low }), aMarket(C, m), aTheme(C, m, { low: P.low }), aBiz(C, m, { low: P.low }), aSize(C, m)], 3);
    return angles.length ? { ...r, html: (r.html || "") + `<p class="ang-lbl">会社の順位のほかに、別の切り口でも見ると</p>` + angleHTML(angles, { note: baseNote(C) }) } : r;
  }
  return ansPulse(C, old.overview ? await old.overview() : null);
}

// ================================================================ 海外の事業・子会社（「日本のハウスメーカーの米国子会社はいくら儲かっていて、何が課題？」）
// 親会社 → 海外の子会社 → その事業の儲け → 現地の同業との差 → 課題 をつないで答える。
// 数字と課題は、有価証券報告書の原文から手で読み取ったテーマ横断カード（data/topic/）を使う。カードが無い業界は、原文から関係する文を自動で拾う。
const REGION = { us: { label: "米国", re: /米国|アメリカ|北米/ }, overseas: { label: "海外", re: /海外|国際事業|米国|アメリカ|北米|豪州|オーストラリア|アジア|欧州/ } };
const ISSUE_RE = /金利|関税|減少|減益|低下|悪化|評価損|減損|在庫|棚卸|値引|インセンティブ|課題|リスク|懸念|高止まり|不透明|延期|低迷|伸び悩|訴訟|人材確保|為替/;
let TOPICS = null;
const loadTopics = async () => TOPICS ||= (await getJSON("data/topic/index.json"))?.cards || [];
const oku = v => v >= 1e4 ? `${Math.floor(v / 1e4)}兆${(v % 1e4).toLocaleString("ja-JP")}億円` : `${v.toLocaleString("ja-JP")}億円`;
const quoteHTML = (name, text, quote, sec, doc = "有価証券報告書") => `<div class="tq"><p><b>${esc(name)}</b>　${esc(text)}</p>${quote ? `<blockquote>「${esc(quote)}」<cite>${esc(`${doc} ${sec || ""}`)}</cite></blockquote>` : ""}</div>`;

async function ansAbroad(P, scopes, cs) {
  const region = P.x.abroad, cards = await loadTopics();
  const meta = cards.find(c => (c.match.region || []).includes(region) && (cs.length ? cs.every(c2 => c.companies.includes(c2.id)) : scopes.some(s => (c.match.groups || []).includes(s.id) || (c.match.sectors || []).includes(s.id))));
  const card = meta && await getJSON(`data/topic/${meta.id}.json`);
  if (card) return ansTopic(card, P, cs);
  return ansAbroadAuto(P, scopes, cs, region);
}
// テーマ横断カードから
// 数字が売上・利益の形でないカード（人手不足・受注残など）は、会社ごとの facts [{label, value, note}] を表にする
const factsCard = (L, card) => !L.some(c => c.facts?.length) ? null : { key: "money", title: card.money_title || "数字で見ると", score: 9,
  say: L.filter(c => c.facts?.length).map(c => `**${c.name}**: ${c.facts.slice(0, 2).map(f => `${f.label} ${f.value}`).join("、")}`).join("\n"),
  html: qaTable(L.flatMap(c => (c.facts || []).map((f, i) => ({ c, f, i }))), [{ h: "会社", l: 1, v: x => x.i ? "" : `<a href="#co=${x.c.id}">${esc(x.c.name)}</a>` }, { h: "項目", l: 1, v: x => esc(x.f.label) }, { h: "数字", v: x => esc(x.f.value) }, { h: "メモ", l: 1, v: x => esc(x.f.note || "") }]) };
// 「ゼネコンの人手不足は？」のようなテーマの問い: index.json の match.words（と業界・国・会社）で、テーマ横断カードを探す
async function themeCard(P, scopes, cs) {
  const t = qn(P.q), has = ws => (ws || []).some(w => w.startsWith("re:") ? new RegExp(w.slice(3), "i").test(t) : t.includes(qn(w)));
  const gs = new Set(scopes.filter(s => s.kind === "group" || s.kind === "sector").map(s => s.id));
  const meta = (await loadTopics()).find(c => c.match.words && has(c.match.words)
    && (!P.markets.length || !c.match.markets || P.markets.some(m => c.match.markets.includes(m)))
    && !(cs.length && c.match.group_only) // 会社名つきの問いは会社ごとの深掘りに任せるカード
    && (cs.length ? cs.every(c2 => c.companies.includes(c2.id)) : [...(c.match.groups || []), ...(c.match.sectors || [])].some(g => gs.has(g))));
  return meta ? getJSON(`data/topic/${meta.id}.json`) : null;
}
async function ansTopic(card, P, cs) {
  const only = cs.length ? new Set(cs.map(c => c.id)) : null, L = only ? card.companies.filter(c => only.has(c.id)) : card.companies;
  const mg = c => c.profit / c.sales, m = mOf(P, "margin"), tags = card.issue_tags, mk = c => c.id.startsWith("US_") ? "us" : "jp";
  const hasMoney = L.length && L.every(c => c.sales > 0 && c.profit != null);
  // 現地の同業（決算データからその場で集計）
  const peers = !(card.peer && hasMoney) ? [] : (await scopeRows({ kind: "group", id: card.peer.group }, P)).filter(c => c.market === card.peer.market && mv(m, c) != null).sort((a, b) => yenSize(b) - yenSize(a));
  const pm = mmed(m, peers), below = L.filter(c => mg(c) < pm), g = mOf(P, "growth"), pg = mmed(g, peers);
  const money = !hasMoney ? factsCard(L, card) : { key: "money", title: card.money_title || "いくら儲かっているか", score: 9,
    say: L.map(c => `**${c.name}**は${c.biz}で売上 ${oku(c.sales)}・${c.profit_label} **${oku(c.profit)}**（利益率 ${pct(mg(c))}）${c.yoy_profit != null ? `、利益は前の期から ${signPct(c.yoy_profit)}` : ""}。`).join("\n"),
    html: barsOf(L.slice().sort((a, b) => b.profit - a.profit).map(c => ({ label: c.name, v: c.profit, mk: mk(c), f: `${oku(c.profit)}（${pct(mg(c))}）`, q: `${c.name}の事業別の売上と利益は？` })), card.money_caption || `${card.region_label}を含む海外の事業の利益（かっこ内は利益率）`, { fmt: "people", key: "p" })
      + qaTable(L, [{ h: "会社", l: 1, v: c => `<a href="#co=${c.id}"><i class="dot ${mk(c)}"></i>${esc(c.name)}</a>` }, { h: "何の数字か", l: 1, v: c => esc(c.biz) }, { h: "決算期", v: c => esc(c.period) }, { h: "売上", v: c => oku(c.sales) },
        { h: "前期比", v: c => c.yoy_sales == null ? "—" : `<span class="${cls(c.yoy_sales)}">${signPct(c.yoy_sales)}</span>` }, { h: "利益", v: c => `${oku(c.profit)}<small class="orig">${esc(c.profit_label)}</small>` },
        { h: "前期比", v: c => c.yoy_profit == null ? "—" : `<span class="${cls(c.yoy_profit)}">${signPct(c.yoy_profit)}</span>` }, { h: "利益率", v: c => pct(mg(c)) }]) };
  if (money && hasMoney && L.some(c => c.facts?.length)) money.html += factsCard(L, card).html;
  const peer = peers.length >= 3 ? { key: "peer", title: `${card.peer.label}と比べると`, score: 8,
    say: `${card.peer.label}${peers.length}社の利益率は中央値 **${pct(pm)}**（売上の前期比は ${signPct(pg)}）。${L.map(c => `${c.name} ${pct(mg(c))}`).join("、")}なので、`
      + (L.length === 1 ? (below.length ? "現地の同業の真ん中に届いていません。" : "現地の同業の真ん中を上回っています。") : below.length === L.length ? "どこも現地の同業の真ん中に届いていません。" : below.length ? `**${below.map(c => c.name).join("・")}は現地の同業の真ん中を下回り**、${L.filter(c => !below.includes(c)).map(c => c.name).join("・")}は上回っています。` : "どこも現地の同業の真ん中を上回っています。")
      + (pg < 0 ? `現地の同業も売上が減っており、市場全体が逆風です。` : ""),
    html: barsOf([...L.map(c => ({ label: `${c.name}の${card.region_label}など`, v: mg(c), mk: "jp" })), ...peers.slice(0, 6).map(c => ({ c, v: mv(m, c), q: coQ(c, m) }))].sort((a, b) => b.v - a.v), `利益率（青は日本の会社の海外事業、橙は${card.peer.label}の大手）`, m),
    q: `${card.peer.market === "us" ? "アメリカ" : ""}の${P.V.groups[card.peer.group]?.words?.[0] || "同業"}の決算状況は？` } : null;
  // 現地の同業と規模（売上）でも比べる
  const sizeCmp = !(peers.length >= 3 && hasMoney) ? null : (() => {
    const ps = peers.filter(c => yenSize(c) != null).sort((a, b) => yenSize(b) - yenSize(a));
    const items = [...L.map(c => ({ label: `${c.name}の${card.region_label}など`, v: c.sales * 1e8, mk: "jp", f: oku(c.sales) })), ...ps.slice(0, 8).map(c => ({ c, v: yenSize(c), f: moneyIn(c.revenue, c.currency, "JPY"), q: `${nm(c)}の売上の推移は？` }))].sort((a, b) => b.v - a.v);
    const rk = c => ps.filter(p => yenSize(p) > c.sales * 1e8).length + 1;
    return { key: "size", title: "規模（売上）で見ると", score: 8.5,
      say: L.map(c => `**${c.name}**の${card.region_label}などの売上 ${oku(c.sales)}は、${card.peer.label}${ps.length}社と並べると **${rk(c)}位**の規模です${ps[0] ? `（最大の${nm(ps[0])}は ${moneyIn(ps[0].revenue, ps[0].currency, "JPY")}）` : ""}。`).join("\n"),
      html: qaBars(items, { cap: `売上の規模（円に換算。日本の会社は海外の事業の売上、橙は${card.peer.label}の会社全体）`, fmt: x => x.f, spot: false }) };
  })();
  const byTag = Object.keys(tags).map(t => ({ t, cs: L.filter(c => (c.issues || []).some(i => i.tag === t)) })).filter(x => x.cs.length).sort((a, b) => b.cs.length - a.cs.length);
  const issue = !byTag.length ? null : { key: "issue", title: card.issue_title || "何が課題か", score: 7,
    say: byTag.slice(0, 4).map(x => `**${tags[x.t]}**（${x.cs.map(c => c.name).join("・")}）`).join("、") + `が挙がっています。下は各社の${card.doc_word || "有価証券報告書"}の言葉です。`,
    html: byTag.map(x => `<p class="tq-h">${esc(tags[x.t])}<small>${x.cs.length}社</small></p>` + x.cs.flatMap(c => (c.issues || []).filter(i => i.tag === x.t).map(i => quoteHTML(c.name, i.text, i.quote, i.sec, card.doc_word))).join("")).join("") };
  const subs = !L.some(c => c.subs?.length) ? null : { key: "subs", title: card.subs_title || "どんな子会社で稼いでいるか", score: 6,
    say: L.filter(c => c.subs?.length).map(c => `${c.name}は${listJa(c.subs.slice(0, 3).map(s => `**${s.name}**`))}${c.subs.length > 3 ? ` など${c.subs.length}社` : ""}`).join("、") + "。" + (card.subs_note ?? "現地の住宅会社を買収して広げています。"),
    html: qaTable(L.flatMap(c => (c.subs || []).map((s, i) => ({ c, s, i }))), [{ h: "親会社", l: 1, v: x => x.i ? "" : `<a href="#co=${x.c.id}">${esc(x.c.name)}</a>` }, { h: card.subs_label || `${card.region_label}の主な会社`, l: 1, v: x => esc(x.s.name) }, { h: "メモ", l: 1, v: x => esc(x.s.note || "") }]),
    q: L.length === 1 ? `${L[0].name}の子会社・グループ会社は？` : null };
  const act = !L.some(c => c.actions?.length) ? null : { key: "act", title: card.act_title || "会社はどう手を打っているか", score: 5, say: L.filter(c => c.actions?.length).map(c => `**${c.name}**: ${c.actions.join("、")}。`).join("\n") };
  const oth = !only && card.others?.length ? { key: "oth", title: "ほかの会社は", score: 4, say: card.others.map(o => `**${o.name}**: ${o.text}`).join("\n") } : null;
  const best = L.slice().sort((a, b) => mg(b) - mg(a))[0];
  // 1社について「課題と今後は？」と聞かれたら、課題 → 今後の打ち手（会社の方針の原文）の順に深掘りする
  if (L.length === 1 && DEEP_RE.test(P.q)) {
    const d = await deepAbroad(L[0], card, P);
    if (d) return { ...(await ansTopicBody()), a: d.a + (sizeCmp ? `\n\n${sizeCmp.say}` : "") + (peers.length && hasMoney ? `\n${card.peer.label}の利益率の真ん中は ${pct(pm)}。${L[0].name}は ${pct(mg(L[0]))} です。` : ""), html: d.html + angleHTML([money, sizeCmp, peer, issue, subs].filter(Boolean), { note: `${esc(card.caveat || "")}出典: ${L.map(c => `<a href="${esc(c.src.url)}" target="_blank" rel="noopener">${esc(c.name)} ${esc(c.src.desc)}</a>`).join("、")}（読み取り ${esc(card.made)}）。` }) };
  }
  function ansTopicBody() { return { chips: [`${L[0].name}の子会社・グループ会社は？`, `${L[0].name}の海外事業を進化させるには？`, card.peer ? `アメリカの${P.V.groups[card.peer.group]?.words?.[0] || "同業"}の決算状況は？` : null].filter(Boolean), src: `${card.doc_word || "有価証券報告書"}の原文から読み取った課題と方針に、決算データの集計を組み合わせた回答` }; }
  const a = (only ? L.map(c => `**${c.name}の${card.focus || `海外（${card.region_label}が中心）の事業`}**: ${c.summary}`).join("\n") : card.lead)
    + (!hasMoney || !peers.length ? "" : L.length > 1 ? `\n儲けは${L.map(c => `${c.name}が ${oku(c.profit)}`).join("、")}で、利益率は${best.name}（${pct(mg(best))}）が最も高く、${card.peer.label}の真ん中は ${pct(pm)} です。` : `\n${card.peer.label}の利益率の真ん中は ${pct(pm)} です。`);
  const a2 = a + (only && sizeCmp ? `\n${sizeCmp.say}` : "");
  const srcs = L.map(c => `<a href="${esc(c.src.url)}" target="_blank" rel="noopener">${esc(c.name)} ${esc(c.src.desc)}</a>`).join("、");
  return { a: a2, html: angleHTML([money, sizeCmp, peer, issue, subs, act, oth].filter(Boolean), { note: `${esc(card.caveat || "")}${peers.length ? "同業の数字は決算データをその場で集計したもの。" : ""}出典: ${srcs}（読み取り ${esc(card.made)}）。` }),
    chips: card.next.filter(q => !only || !q.includes("日本の")).slice(0, 4), src: `${card.doc_word || "有価証券報告書"}の原文から読み取った${peers.length ? "数字と、決算データの集計を組み合わせた回答" : "数字と課題をまとめた回答"}` };
}
// 「課題と今後」の深掘り（1社）: 今の課題（カードの issues）→ 今後（カードの actions、特徴カードの戦略、有報「経営方針」の海外の文）→ 規模感
const DEEP_RE = /課題|今後|これから|将来|見通し|展望|戦略|方針|どうなる|どうする|打ち手|深掘り|リスク|現状/;
async function deepAbroad(e, card, P) {
  const [text, ins, gc] = await Promise.all([getJSON(`data/text/${encodeURIComponent(e.id)}.json`), getJSON(`data/insight/${encodeURIComponent(e.id)}.json`), getJSON(`data/groupco/${encodeURIComponent(e.id)}.json`)]);
  const RG = /海外|米国|アメリカ|北米|豪州|オーストラリア|アジア|欧州|グローバル/;
  const pol = String(text?.sections?.policy || "").split(/(?<=。)/).map(x => x.trim().replace(/^[（(]\s*[0-9０-９]+\s*[)）]\s*/, ""))
    .filter(x => RG.test(x) && /てまいります|推進|取り組んで|取組|目指|進めて|強化|拡充|図って/.test(x) && !/経済は|景気|^\*|人財|DEI/.test(x) && x.length < 200);
  const strat = (ins?.strategy?.points || []).filter(p => RG.test(p.title + p.detail));
  // 特徴カードのリスクは、テーマ横断カードの課題が少ないときだけ足す（同じ話が2回並ばないように）
  const risks = (e.issues || []).length >= 2 ? [] : (ins?.risks || []).filter(p => RG.test(p.title + p.detail));
  const tgt = (ins?.facts || []).find(f => /目標/.test(f.label));
  const ab = gc?.items?.filter(x => x.country !== "日本") || [];
  const cnt = {}; ab.forEach(x => cnt[x.country] = (cnt[x.country] || 0) + 1);
  const lines = [`**${e.name}の海外事業: 今の課題と今後**`, e.summary, "", "**今の課題**", ...(e.issues || []).map(i => `- ${i.text}`), ...risks.map(r => `- ${r.title}: ${r.detail}`), "",
    "**今後（会社の方針と打ち手）**", ...(e.actions || []).map(x => `- ${x}`), ...strat.map(p => `- ${p.title}: ${p.detail}`)];
  if (tgt) lines.push(`- 全社の目標: ${tgt.value}（${tgt.note || tgt.label}）`);
  if (ab.length) lines.push("", `**規模感**: 会社サイトのグループ会社一覧では、海外に ${ab.length}社（${Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join("、")}）。`);
  const html = pol.length ? `<div class="ang"><p class="ang-lbl">有価証券報告書「経営方針・対処すべき課題」で海外について書かれていること（原文）</p>${pol.slice(0, 5).map(x => `<blockquote class="tq">「${esc(x)}」</blockquote>`).join("")}</div>` : "";
  return { a: lines.join("\n"), html };
}
// カードが無いとき: 重点38社の有報の原文（経営成績の分析・リスク・方針）と、事業別の数字・関係会社から自動で拾う
async function ansAbroadAuto(P, scopes, cs, region) {
  const R = REGION[region], sc = scopes[0];
  let rows = cs.length ? cs : (await scopeRows(sc || { kind: "focus" }, P)).filter(c => c.market === "jp");
  rows = rows.filter(c => c.market === "jp").sort((a, b) => (yenSize(b) || 0) - (yenSize(a) || 0)).slice(0, 12);
  const F = await Promise.all(rows.map(async c => ({ c, text: await getJSON(`data/text/${encodeURIComponent(c.id)}.json`), onto: await ontoDetail(c.id), rel: await getJSON(`data/u/rel/${encodeURIComponent(c.id)}.json`) })));
  const SEC = { mdna: "経営成績の分析", risks: "事業等のリスク", policy: "経営方針・課題" };
  const got = F.map(f => {
    const segs = (f.onto?.segments || []).filter(s => R.re.test(s.name) && s.sales > 0 && s.unit === "億円");
    const subs = (f.rel?.affiliates || []).filter(a => !a.held_by && /LLC|Inc\.?|Corp|L\.P\.|Ltd|Pty|GmbH|S\.A\.|PTE|Co\.,/i.test(a.name)).map(a => a.name.replace(/（\s*）/g, "").trim());
    const sents = Object.entries(SEC).flatMap(([k, lab]) => String(f.text?.sections?.[k] || "").split(/(?<=。)/).map(s => s.trim()).filter(s => s.length > 20 && s.length < 220 && !/^[(（\[]|単位/.test(s) && R.re.test(s) && !/[0-9,]{6,}[0-9△－]{4,}/.test(s)).map(s => ({ s, lab, hot: ISSUE_RE.test(s), num: /[0-9０-９]+(億|百万)円/.test(s) })));
    return { ...f, segs, subs, money: sents.filter(x => x.num).slice(0, 2), issues: sents.filter(x => x.hot && !x.num).slice(0, 3) };
  }).filter(x => x.segs.length || x.money.length || x.issues.length);
  const label = cs.length ? cs.map(nm).join("・") : `日本の${sc ? scopeLabel(sc, P) : "重点38社"}`;
  if (!got.length) return { a: `${label}の${R.label}事業について、手元の有価証券報告書のデータからは数字も記述も拾えませんでした。事業別の数字に${R.label}の区分が無く、原文の本文を持っているのも建設・住宅・プラントの38社だけです。`, chips: ["日本のハウスメーカーの米国事業は？", "積水ハウスの地域別の売上は？"] };
  const withSeg = got.filter(x => x.segs.length);
  const money = withSeg.length ? { key: "money", title: "いくら儲かっているか", score: 9,
    say: withSeg.map(x => x.segs.map(s => `**${nm(x.c)}**の${s.name}は売上 ${oku(s.sales)}${s.profit != null ? `・利益 ${oku(s.profit)}（利益率 ${pct(s.profit / s.sales)}）` : ""}`).join("、")).join("。") + `。事業別の数字に${R.label}の区分があるのはこの${withSeg.length}社です。` } : null;
  const prose = got.filter(x => x.money.length), issue = got.filter(x => x.issues.length);
  const angles = [money,
    prose.length ? { key: "prose", title: "原文にある数字", score: 8, say: `${R.label}に触れて金額を書いている文を、有価証券報告書から拾いました。`, html: prose.flatMap(x => x.money.map(m => quoteHTML(nm(x.c), "", m.s, m.lab))).join("") } : null,
    issue.length ? { key: "issue", title: "何が課題か", score: 7, say: `${R.label}と、金利・減益・リスクなどの言葉が同じ文に出てくるところです（${issue.map(x => nm(x.c)).join("・")}）。`, html: issue.flatMap(x => x.issues.map(m => quoteHTML(nm(x.c), "", m.s, m.lab))).join("") } : null,
    got.some(x => x.subs.length) ? { key: "subs", title: "海外の子会社", score: 6, say: got.filter(x => x.subs.length).map(x => `**${nm(x.c)}**: ${x.subs.slice(0, 5).join("、")}${x.subs.length > 5 ? " など" : ""}`).join("\n") } : null].filter(Boolean);
  return { a: `${label}の${R.label}事業について、この業界はまだ手で読み込んだまとめが無いので、有価証券報告書の原文と事業別の数字から**関係するところを自動で拾いました**（${got.length}社）。${withSeg.length ? "" : `事業別の数字に${R.label}の区分がある会社は無く、儲けは原文の文から読み取る形になります。`}`,
    html: angleHTML(angles, { note: "文は原文のままです。自動で拾っているので、関係の薄い文が混じることがあります。会社名を押すと出典の原文を確認できます。" }),
    chips: ["日本のハウスメーカーの米国事業は？", ...got.slice(0, 2).map(x => `${nm(x.c)}の地域別の売上は？`)], src: "有価証券報告書の原文から自動で拾った回答" };
}
