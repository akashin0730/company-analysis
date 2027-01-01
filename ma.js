"use strict";
// M&A（#ma）— 買収先を条件で探す／会社ごとの買い手候補・買収先候補・買い方／買い手×相手の試算／実例。
// 数字は data/u/ma.json（scripts/universe.py の step_views が毎週作る、1社1行）、実例は data/ma/cases.json（手書き）。
// すべてブラウザの中で決まった式で計算する。app.js・ask.js の関数（loadOnto, maPlan, maHtml, moneyIn など）を使う。

const MA_BIZ_SKIP = new Set(["overseas"]);
const MA_FIN = new Set(["7050", "7100", "7150", "7200"]); // 銀行・証券・保険・その他金融。現金や借入の意味が違う
let MA = null, MA_CASES = null;
async function loadMA() {
  if (MA) return MA;
  const [d, O, cs, N, , F, X] = await Promise.all([getJSON("data/u/ma.json"), loadOnto(), getJSON("data/ma/cases.json"), getJSON("data/onto/names_ja.json"), fxReady, loadFcAll(), loadUnl(), loadTw(), loadEu()]);
  if (!d) return null;
  MA_CASES = cs || { cases: [] };
  const today = new Date().toISOString().slice(0, 10);
  const live = Object.fromEntries(MA_CASES.cases.filter(c => c.live && c.live >= today && c.target_id).map(c => [c.target_id, c]));
  const fc = Object.fromEntries((F?.rows || []).map(fcObj).map(r => [r.id, r]));
  const rows = d.companies.map(r => {
    const c = Object.fromEntries(d.fields.map((f, i) => [f, r[i]])), o = O?.byId?.[c.id], k = FX[c.cur] ?? 1;
    c.market = c.id.startsWith("JP_") ? "jp" : "us"; c.code = c.id.slice(3); c.currency = c.cur;
    for (const f of ["rev", "op", "ni", "eq", "cash", "ocf", "cap"]) if (c[f] != null) c[f] *= 1e6;
    c.revY = c.rev * k; c.capY = c.cap * k; c.eqY = c.eq != null ? c.eq * k : null;
    c.fin = MA_FIN.has(c.sec); c.pbr = c.eq > 0 ? c.cap / c.eq : null; c.per = c.ni > 0 ? c.cap / c.ni : null;
    c.cashR = !c.fin && c.cash != null ? c.cash / c.cap : null;
    c.shares = c.price > 0 ? c.cap / c.price : null;
    c.sub = o?.sub; c.biz = (o?.b || []).filter(b => !MA_BIZ_SKIP.has(b)); c.main = (o?.mb || []).filter(b => !MA_BIZ_SKIP.has(b)); c.live = live[c.id] || null;
    c.ja = N?.names?.[c.id] || []; c.fk = maGrow(fc[c.id]);
    return c;
  });
  for (const r of X.rows) if (r.est_cap > 0 && r.net_income != null) rows.push(maUnl(r));
  for (const c of TW.rows) if (c.cap > 0 && c.ni != null) rows.push(twMaRow(c));
  for (const c of EU.rows) if (c.cap > 0) rows.push(euMaRow(c));
  return MA = { rows, byId: Object.fromEntries(rows.map(c => [c.id, c])), O, updated: d.updated };
}
// 非上場企業の1行。株価が無いので cap は見積もり（est: true）。PBR・PER・買収されやすさは、株価があって初めて意味を持つので出さない
function maUnl(r) {
  const cap = r.est_cap, fin = MA_FIN.has(r.sector), biz = f => (r[f] || []).filter(b => !MA_BIZ_SKIP.has(b));
  return { id: r.id, name: r.name, sec: r.sector, cur: "JPY", currency: "JPY", market: "jp", code: "非上場", est: true, estPbr: r.est_pbr, fy: r.fy_end.slice(0, 7),
    kk: !!r.kk, rev: r.revenue ?? null, op: r.operating_income ?? r.pretax_income ?? null, ni: r.net_income, eq: r.equity, cash: r.cash ?? null, ocf: r.ocf ?? null, cap,
    revY: r.revenue ?? null, capY: cap, eqY: r.equity, m: r.pretax_margin ?? r.op_margin ?? null, g: r.rev_cagr3 ?? null, payout: r.payout ?? null, amort: r.amort, parent: r.parent ?? null, top10: r.top10 ?? null,
    fin, pbr: null, per: null, price: null, shares: null, cashR: !fin && r.cash != null ? r.cash / cap : null, sub: r.sub, biz: biz("b"), main: biz("mb"), owners: Object.fromEntries(r.owners || []), live: null, ja: [], fk: null };
}
// 値段が推定（est）の会社のうち、日本の非上場企業。欧州の会社は上場しているが、株価のデータが無いので推定
const maUnlisted = c => !!c.est && c.market === "jp";
// 株価への上乗せ。発表のあとの株価は買収の条件に引っぱられているので 0、非上場は見積もりの値段そのもので考えるので 0
const maHot = t => t.live && (t.pd || "") >= t.live.date; // 買収の発表より後の株価か
const maPrem = t => maHot(t) || maUnlisted(t) ? 0 : MA_PREM;
// 未来予測から、今の利益が1・2・3年後に何倍になるか（営業利益の動きを純利益にも当てる）。利益率が低すぎて倍率が暴れる会社は使わない
function maGrow(f) {
  if (!f || !(f.m0 > 0.02) || f.m1 == null || f.m3 == null || !f.g1 || !f.g3) return null;
  const k = x => Math.max(0.4, Math.min(2.5, x)), a = k(f.g1 * f.m1 / f.m0), c = k(f.g3 * f.m3 / f.m0);
  return [a, (a + c) / 2, c];
}
// 払った金額を、毎年の利益（ni × 予測の倍率 ＋ 相乗効果）で取り戻すまでの年数。4年目からは3年後の利益が続くとする
function maPayback(price, ni, fk, syn = 0) {
  const y = [0, 1, 2].map(i => ni * (ni > 0 && fk ? fk[i] : 1) + syn);
  let left = price;
  for (let i = 0; i < 3; i++) { if (y[i] > 0 && y[i] >= left) return i + left / y[i]; left -= y[i]; }
  return y[2] > 0 ? 3 + left / y[2] : null;
}
const maBack = t => maPayback(t.cap * (1 + maPrem(t)), t.ni, t.fk); // 全株を買う場合の目安
const maYen = (v, cur) => moneyIn(v, cur, "JPY");
const maName = c => nm(c);

// ---------------------------------------------------------------- 相性（買い手 b・相手 t）
// held: 買い手がすでに持っている相手の株の割合
function maFit(b, t, held = 0, own = false, O = MA.O) {
  if (b.id === t.id || b.live || (b.est && !own) || b.fin !== t.fin || held >= 0.99) return null; // 買い手の候補は、株価のある会社だけ（own: 値段が推定の会社も入れる。自分で買い手に選んだときと、相手も欧州の会社のとき）
  const why = [], care = [];
  let s = 0;
  // 事業の近さ
  const sub = b.sub && b.sub === t.sub, sec = b.sec === t.sec;
  const main = b.main.filter(x => t.main.includes(x)), both = b.biz.filter(x => t.biz.includes(x));
  const uni = new Set([...b.biz, ...t.biz]).size || 1;
  if (!sub && !sec && !main.length && held < 0.05) return null;
  if (sub) { s += 24; why.push(`どちらも${O.subs[b.sub]}`); }
  else if (sec) { s += b.sub && t.sub ? 9 : 14; why.push(`同じ業種（${O.sectors[b.sec]}）`); }
  if (main.length) { s += 10; if (!sub) why.push(`主力の事業が重なる（${main.slice(0, 2).map(x => O.business_types[x]).join("・")}）`); }
  s += both.length / uni * 14;
  // 払えるか（3割上乗せで全株を買う場合）
  const cost = t.capY * (1 + maPrem(t)) * (1 - held), r = cost / b.capY;
  if (r > 1) return null;
  s += r <= 0.1 ? 26 : r <= 0.3 ? 22 : r <= 0.6 ? 10 : 2;
  if (!b.fin && b.cash != null && b.cash * (FX[b.cur] ?? 1) >= cost) { s += 6; why.push(`手元の現金だけで買える規模（約${bigYen(cost)}）`); }
  else if (r <= 0.3) why.push(`買う金額（約${bigYen(cost)}）は買い手の時価総額${b.est ? "（推定）" : ""}の${Math.max(1, Math.round(r * 100))}%`);
  else care.push(`買う金額（約${bigYen(cost)}）が買い手の時価総額の${Math.round(r * 100)}%と重い`);
  // 規模: 小さすぎると買い手の数字がほとんど動かない
  const q = t.revY != null && b.revY ? t.revY / b.revY : null; // 決算公告の会社は売上が無いことがある
  if (q == null) { if (r < 0.003) s -= 10; } else if (q < 0.01) s -= 14; else if (q < 0.03) s -= 4; else if (q <= 0.4) { s += 6; why.push(`買い手の売上が約${Math.round(q * 100)}%増える`); }
  // すでにある関係
  if (held >= 0.5) { s += 26; why.unshift(`すでに${pct(held)}を持つ親会社。残りを買えば完全子会社`); }
  else if (held >= 0.03) { s += 12 + held * 40; why.unshift(`すでに${pct(held)}を持つ株主`); }
  if (b.m != null && t.m != null && b.m > t.m + 0.03 && b.m < 0.6) { s += 5; why.push(`買い手の利益率（${pct(b.m)}）が高く、相手（${pct(t.m)}）を良くする余地`); }
  if (b.g != null && t.g != null && t.g > b.g + 0.03 && t.g < 1) { s += 4; why.push(`相手のほうが速く伸びている（年${signPct(t.g)}）`); }
  if (b.parent) { s -= 14; care.push("買い手が上場子会社で、大きな決断には親会社の意向が絡む"); }
  if (t.parent && held < 0.5) { s -= 16; care.push(`相手に親会社（${esc(nfk(t.parent).replace(/株式会社|㈱/g, ""))}）がいて、その同意が要る`); }
  if (t.ni < 0) { s -= 8; care.push("相手は直近の決算が赤字"); }
  if (b.ni < 0) s -= 16;
  if (b.market === t.market) s += 4;
  if (t.est && !maUnlisted(t)) care.push("株価のデータが無く、値段は決算からの推定");
  else if (t.est) care.push("非上場なので値段は推定。株主が売る気になるかどうかがすべて");
  if (t.live) care.push(`${t.live.buyer}による買収の手続きが進行中`);
  return { b, t, held, cost, r, s: Math.max(1, Math.min(99, Math.round(s))), why, care };
}
// つながりのデータから、その会社が持つ株・持たれている株
async function maHeld(id) {
  const L = (await ontoDetail(id))?.links || {}, by = {}, of = {}; // by: 株主 → 割合, of: 出資先 → 割合
  const put = (o, x) => { const r = x.ratio ?? (x.vote != null ? x.vote / 100 : null); if (x.id && r > 0 && r <= 1) o[x.id] = Math.max(o[x.id] || 0, r); };
  (L.holders || []).forEach(x => put(by, x)); (L.up || []).forEach(x => put(by, x)); (L.down || []).forEach(x => put(of, x));
  for (const [o, t, r] of TW?.d.links || []) { if (t === id) by[o] = Math.max(by[o] || 0, r); if (o === id) of[t] = Math.max(of[t] || 0, r); } // 台湾の会社との持ち株
  for (const [o, t, r] of EU?.d.links || []) { if (t === id) by[o] = Math.max(by[o] || 0, r); if (o === id) of[t] = Math.max(of[t] || 0, r); }
  if (MA.byId[id]?.owners) Object.assign(by, MA.byId[id].owners);
  else for (const t of MA.rows) if (t.owners?.[id]) of[t.id] = t.owners[id];
  return { by, of };
}
async function maBuyers(id, mkOk = mkOn) {
  const t = MA.byId[id]; if (!t) return [];
  const { by } = await maHeld(id);
  return MA.rows.filter(b => mkOk(b.market) || by[b.id] >= 0.03).map(b => maFit(b, t, by[b.id] || 0, t.market === "eu")).filter(Boolean).sort((x, y) => y.s - x.s || y.b.capY - x.b.capY);
}
async function maTargets(id, mkOk = mkOn) {
  const b = MA.byId[id]; if (!b || maUnlisted(b)) return [];
  const { of } = await maHeld(id), out = [];
  for (const t of MA.rows) {
    if (!mkOk(t.market) && !(of[t.id] >= 0.03)) continue;
    const f = maFit(b, t, of[t.id] || 0, true); if (!f) continue;
    // 買いやすさ（株主の散らばり・ファンド・割安）を足す
    if (t.takeover != null) { f.s += Math.round((t.takeover - 35) / 5); if (t.takeover >= 60 && f.held < 0.5) f.why.push(`買収されやすさの目安が${t.takeover}点と高め`); }
    if (t.act > 0) f.why.push(`物言う株主が${pct(t.act)}を持ち、売り手になりうる`);
    if (t.pbr != null && t.pbr < 1) { f.s += 4; f.why.push(`PBR ${t.pbr.toFixed(2)}倍と純資産より安い`); }
    f.s = Math.max(1, Math.min(99, f.s)); out.push(f);
  }
  return out.sort((x, y) => y.s - x.s || y.t.capY - x.t.capY);
}

// ---------------------------------------------------------------- 試算
const maTax = c => c.market === "jp" ? 0.3 : c.market === "tw" ? 0.2 : 0.25; // 台湾の法人税率は20%
const maPlace = () => MK === "all" ? "日米欧台" : mkt(MK);
const maDefaults = (b, t) => ({ prem: maPrem(t) * 100, stake: 100, stock: 0, cash: b.fin ? 0 : 50, rate: b.cur === "JPY" ? 2.5 : b.cur === "TWD" ? 3 : b.market === "eu" && b.cur !== "GBP" ? 4 : 6, syn: 0, years: b.amort ? 10 : 0, want: b.cur === "JPY" ? 6 : b.cur === "TWD" ? 7 : 8 });
// 金額はすべて買い手の通貨。効果が1年分そろった姿を出す
function maDeal(b, t, held, p) {
  const k = (FX[t.cur] ?? 1) / (FX[b.cur] ?? 1), tax = maTax(t), had = held > 0.5; // すでに子会社なら売上と営業利益は入っている
  const add = Math.max(0, p.stake / 100 - held); // 新しく買う割合
  const cap = t.cap * k, price = cap * (1 + p.prem / 100) * add;
  const stock = price * p.stock / 100, cashUse = b.fin ? 0 : Math.min(price - stock, Math.max(0, (b.cash || 0) * p.cash / 100)), debt = price - stock - cashUse;
  const syn = t.rev * k * p.syn / 100, synNet = syn * (1 - tax) * (had ? add : p.stake / 100);
  const book = t.eq != null ? t.eq * k * add : null, gw = book != null ? price - book : null;
  // すでに子会社なら、残りを買っても帳簿の上でのれんは増えない（差額は純資産から引かれる）
  const amort = !had && p.years > 0 && gw > 0 ? gw / p.years : 0;
  const interest = debt * p.rate / 100 * (1 - maTax(b));
  const dNi = t.ni * k * add + synNet - interest - amort, ni = b.ni + dNi;
  const newSh = stock > 0 && b.price ? stock / b.price : 0, eps0 = b.shares ? b.ni / b.shares : null, eps1 = b.shares ? ni / (b.shares + newSh) : null;
  const epsUp = eps0 > 0 ? eps1 / eps0 - 1 : null;
  // 払った金額に対する1年の利益（利息とのれんの償却を引く前）
  const earn = t.ni * k * add + synNet, yld = price > 0 ? earn / price : null;
  const base = cap * add, maxPrem = base > 0 ? earn / (p.want / 100) / base - 1 : null;
  const needNi = price * p.want / 100 - t.ni * k * add; // 求める利回りに足りない利益（税引後）
  const w = had ? add : p.stake / 100, needSyn = needNi > 0 && w > 0 ? needNi / (1 - tax) / w : 0;
  const eq1 = b.eq != null ? b.eq + stock - (had && gw > 0 ? gw : 0) : null, ocf = (b.ocf || 0) + (had ? 0 : (t.ocf || 0) * k);
  return { k, add, had, price, stock, cashUse, debt, syn, book, gw, amort, interest, dNi, ni, eps0, eps1, epsUp, newSh, earn, yld, maxPrem, needSyn, dilute: newSh && b.shares ? newSh / (b.shares + newSh) : 0,
    payback: price > 0 ? maPayback(price, t.ni * k * add, t.fk, synNet) : null, rev: b.rev == null || t.rev == null ? null : b.rev + (had ? 0 : t.rev * k), op: b.op != null && t.op != null ? b.op + (had ? 0 : t.op * k) + syn - amort : null,
    de: eq1 > 0 ? debt / eq1 : null, debtYears: debt > 0 && ocf > 0 ? debt / ocf : debt > 0 ? Infinity : 0, synPct: t.rev ? needSyn / (t.rev * k) : null };
}
function maVerdict(d, p) {
  if (d.add <= 0) return ["買う株がありません", "mid", "すでに目標の割合を持っています。買う割合を上げてください。"];
  const pay = d.yld >= p.want / 100, eps = d.epsUp == null || d.epsUp >= 0, heavy = d.de > 0.7 || d.debtYears > 8, mid = d.de > 0.35 || d.debtYears > 4;
  if (pay && eps && !mid) return ["数字の上では買いやすい", "lo", "払う金額に見合う利益があり、買い手の1株利益も増え、借入も重くありません。"];
  if (heavy && !pay) return ["負担が重い", "hi", "借入が重いうえ、相手の今の利益だけでは求める利回りに届きません。"];
  if (heavy) return ["お金の工面がカギ", "mid", "利益は見合いますが、借入が重くなります。自社の株で一部を払うか、先に過半数だけ買う形が考えられます。"];
  if (!pay) return ["相乗効果しだい", "mid", `今の利益だけでは求める利回りに届きません。${eps ? "1株利益は増えますが、" : ""}買った後にどれだけ利益を増やせるかで決まります。`];
  return ["条件しだい", "mid", eps ? "利益は見合いますが、借入が少し重めです。" : "利益は見合いますが、のれんの償却や利息・新しい株の分で、当面は1株利益が下がります。"];
}

// 非上場の会社の買い方（app.js の maPlan から呼ぶ）
function maPlanUnl(v, row, R, seg) {
  const H = R?.shareholders || [], par = row.parent, M = [], yen = x => moneyIn(x, "JPY", "JPY"), segN = (seg?.items || []).filter(x => x.sales > 0).length;
  const nh = s => nfk(s).replace(/株式会社|㈱/g, "").trim(), top = H.filter(h => h.kind !== "trust").slice(0, 3), topR = top.reduce((s, h) => s + (h.ratio || 0), 0);
  const add = (key, fit, name, how, why, care) => M.push({ key, fit, name, how, why: why.filter(Boolean), care });
  if (row.delisted) return { methods: [], cap: null, capY: null, caution: "" };
  const all = row.est_cap != null ? `全株なら約 ${yen(row.est_cap)}（純資産 × 上場同業のPBR中央値 ${row.est_pbr.toFixed(2)}倍の推定）` : "";
  if (par) add("parent", 3, "親会社から株を買い取る", `${nh(par)}が過半数の株を持っています。親会社と話がまとまれば、支配権が一度に移ります。`, [all], "親会社にとって大事な子会社なら売りに出ません。親会社の中計で「非中核」とされていないかを先に確かめます。");
  else if (top.length) add("block", topR >= 0.5 ? 3 : 2, "大株主と直接交渉して株を買い取る（株式譲渡）", `${top.map(h => `${nh(h.name)}（${pct(h.ratio)}）`).join("、")}と交渉します。市場で買えないので、大株主が売ると決めるかどうかで決まります。`,
    [topR >= 0.5 ? `上位${top.length}名で ${pct(topR)} を持ち、話す相手が少ない` : `上位${top.length}名を合わせても ${pct(topR)} で、多くの株主をまとめる必要がある`, all], "株の譲渡に会社（取締役会）の承認が要る定めを置いている会社が多く、会社側の同意も必要になります。");
  else if (row.kk) add("block", 2, "株主と直接交渉して株を買い取る（株式譲渡）", "オーナー経営者や創業家が株の大半を持つ会社が多く、株主が売ると決めれば支配権が一度に移ります。", ["株主の名簿は公開されていないので、取引銀行・税理士・M&A仲介会社などを通じて話を持ちかけるのが入り口になります", all], "株の譲渡に会社の承認が要る定めを置いている会社がほとんどで、経営者の個人保証や後継ぎの扱いも交渉の中身になります。");
  add("step", par ? 1 : 2, "資本業務提携から始めて、段階的に買い増す", "新しい株を引き受けて一部を持ち、共同事業の実績を作ってから過半数へ進みます。", ["相手に成長の資金が入るので、受け入れられやすい"], "ほかの株主の持ち分が薄まるため、株主総会の特別決議が要ることがあります。");
  if (segN >= 2) add("carve", 2, "欲しい事業だけ買う（事業譲渡・会社分割）", "会社全体ではなく、必要な事業だけを切り出して買います。", [`事業が ${segN} つに分かれている`], "契約や許認可、従業員の移し替えに手間がかかります。");
  M.sort((a, b) => b.fit - a.fit);
  return { methods: M, cap: row.est_cap, capY: row.est_cap, caution: row.kk ? "決算公告に株主は載らないので、まず登記や信用調査で株主と役員を確かめるところから始まります。" : "非上場でも、有価証券報告書を出している会社の株をまとめて買うときは、公開買付け（TOB）が必要になることがあります（株主が少なく全員が同意する場合などの例外あり）。" };
}

// ---------------------------------------------------------------- 部品
const maCaseHtml = cs => `<ol class="ma-cases">${cs.map(c => `<li><p class="ma-ct"><span>${esc(c.date.replace("-", "年") + "月")}</span><b>${c.buyer_id && MA?.byId[c.buyer_id] ? `<a href="#ma=${c.buyer_id}">${esc(c.buyer)}</a>` : esc(c.buyer)} → ${c.target_id && MA?.byId[c.target_id] ? `<a href="#ma=${c.target_id}">${esc(c.target)}</a>` : esc(c.target)}</b><em class="${c.status === "撤回" ? "hi" : ""}">${esc(c.status)}</em></p>
  <p>${esc(c.deal)}${c.premium != null ? `（前日の株価に${pct(c.premium)}上乗せ）` : ""}</p><p class="ma-les">${esc(c.lesson)}</p><p class="small muted">${c.how.map(h => MA_HOW[h]).filter(Boolean).join("・")}　<a href="${esc(c.url)}" target="_blank" rel="noopener">出典: ${esc(c.src)}</a></p></li>`).join("")}</ol>`;
const MA_HOW = { parent: "親会社がからむ", block: "大株主から", step: "段階的に", tob: "TOB", stock: "自社の株で払う", mbo: "MBO", carve: "事業だけ", merger: "合併", hostile: "同意なき買収" };
// 会社ごとの M&A の歩み（data/deep/<id>.json の ma。Claude が公表資料を読んで手で整理）。会社ページの「M&A」タブと #ma=ID で共通
const maDeepOf = async id => (await getJSON(`data/deep/${encodeURIComponent(id)}.json`))?.ma || null;
const maYm = d => { const [y, m] = d.split("-"); return y + "年" + (m ? +m + "月" : ""); };
function maDeepHtml(m, max = Infinity, us = false) {
  const src = x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">出典: ${esc(x.src)}</a>`, co = (id, n) => id ? `<a href="#ma=${esc(id)}">${esc(n)}</a>` : esc(n);
  let h = m.style ? `<p class="plan-head">${esc(m.style)}</p>` : "";
  if (m.want?.length) h += `<h3>何を買いたがっていそう？</h3><ul class="points">${m.want.map(w => `<li><b>${esc(w.what)}</b><span>${esc(w.why)}${w.url ? `（${src(w)}）` : ""}</span></li>`).join("")}</ul>`;
  if (m.budget?.length) h += `<h3>M&A に使うお金</h3><div class="facts">${m.budget.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}${f.url ? ` ${src(f)}` : ""}</em></div>`).join("")}</div>`;
  if (m.deals?.length) h += `<h3>これまでの M&A</h3><ol class="ma-cases">${m.deals.slice(0, max).map(d => `<li><p class="ma-ct"><span>${esc(maYm(d.date))}</span><b>${co(d.target_id, d.target)}</b><em>${esc(d.side)}</em></p>
    ${d.stake || d.price ? `<p><b>${[d.stake && (d.side === "買った" ? "持ち分 " : "") + d.stake, d.price].filter(Boolean).map(esc).join("・")}</b></p>` : ""}<p>${esc(d.deal)}</p>${d.aim ? `<p class="ma-les">狙い: ${esc(d.aim)}</p>` : ""}${d.after ? `<p>その後: ${esc(d.after)}</p>` : ""}<p class="small muted">${src(d)}</p></li>`).join("")}</ol>`;
  if (m.holders?.length) h += `<h3>大株主の変化</h3><ul class="points">${m.holders.map(x => `<li><b>${esc(maYm(x.date))}　${esc(x.who)}</b><span>${x.before || x.after ? `${esc(x.before || "—")} → ${esc(x.after || "—")}。` : ""}${esc(x.note || "")}（${src(x)}）</span></li>`).join("")}</ul>`;
  return h + `<p class="note">会社の発表・${us ? "年次報告書（10-K）" : "有価証券報告書"}・報道を Claude が ${esc(m.read)} に読んで手で整理しました。${esc(m.caveat || "")}</p>`;
}
const maNote = () => `<p class="note">直近の通期決算と株価から、決まった式で機械的に出した目安です（${esc(MA.updated)} 更新）。株価は、日本の会社は決算期末、米国の会社は2〜6週間ほど前の値で、今の時価総額とは違います。会社の意向、買収防衛策、借入の総額、簿外の債務などは見ていません。実際に買収の動きがあることを示すものではなく、投資や取引の判断にはお使いにならないでください。</p>`;

// 会社名を入れて選ぶ欄
function maPick(el, { label, placeholder, onpick }) {
  el.innerHTML = `<label class="ma-pick"><span>${esc(label)}</span><input placeholder="${esc(placeholder)}" autocomplete="off" role="combobox" aria-expanded="false"><ul hidden role="listbox"></ul></label>`;
  const inp = $("input", el), ul = $("ul", el), norm = s => qn(s).replace(/株式会社|㈱/g, "");
  let hits = [];
  const show = () => {
    const q = norm(inp.value);
    const rank = c => c.code.toLowerCase() === q || norm(c.name) === q ? 0 : [c.name, ...c.ja].some(n => norm(n).startsWith(q)) ? 1 : 2;
    hits = !q ? [] : MA.rows.filter(c => c.code.toLowerCase().startsWith(q) || [c.name, ...c.ja].some(n => norm(n).includes(q))).sort((a, b) => rank(a) - rank(b) || b.capY - a.capY).slice(0, 8);
    ul.innerHTML = hits.map((c, i) => `<li role="option" data-i="${i}"><i class="dot ${c.market}"></i>${esc(c.name)}<small>${esc(c.code)}・${esc(MA.O.sectors[c.sec])}</small></li>`).join("") || (q ? `<li class="none">見つかりません（値段を計算できない会社は出ません）</li>` : "");
    ul.hidden = !q; inp.setAttribute("aria-expanded", String(!!q));
    $$("[data-i]", ul).forEach(li => li.onmousedown = e => { e.preventDefault(); ul.hidden = true; onpick(hits[+li.dataset.i]); });
  };
  inp.oninput = inp.onfocus = show;
  inp.onblur = () => setTimeout(() => ul.hidden = true, 150);
  inp.onkeydown = e => { if (e.key === "Enter" && hits[0]) { e.preventDefault(); onpick(hits[0]); } };
}

// ---------------------------------------------------------------- 画面: 振り分け
async function renderMA(arg) {
  clearCharts();
  document.title = `M&A | ${SITE}`;
  if (!MA) $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const want = location.hash, ok = await Promise.all([loadMA(), loadUni()]);
  if (location.hash !== want) return;
  if (!ok[0]) { $("#app").innerHTML = '<p>M&A のデータはまだありません。次のデータ更新までお待ちください。 <a href="#">入口へ戻る</a></p>'; return; }
  const [id, qs = ""] = arg.split("&"), by = qs.match(/^by=([\w.-]+)/)?.[1];
  if (/^find:/.test(id)) maPreset(id.slice(5));
  if (!MA.byId[id] && MA.byId[TW_ADR[id]]) return location.replace("#ma=" + TW_ADR[id] + (qs ? "&" + qs : "")); // 米国にも上場する台湾の会社は、台湾の株価で試算する
  if (!MA.byId[id] && MA.byId[euOf(id)]) return location.replace("#ma=" + euOf(id) + (qs ? "&" + qs : "")); // 米国にも上場する欧州の会社は、預託証券の株数の換算が要るので、欧州側の推定額で試算する
  if (/^(JP|US|TW|EU)_/.test(id) && !MA.byId[id]) { $("#app").innerHTML = `<p>${isUnl(id) ? esc(UNL?.byId[id]?.no_price || "データが足りません") + "。" : "この会社は株価か株式数のデータが足りず、買収の試算ができません。"} <a href="#co=${esc(id)}">会社ページへ</a>・<a href="#ma">M&A の入口へ</a></p>`; return; }
  if (MA.byId[id] && MA.byId[by] && by !== id) await drawDeal(MA.byId[by], MA.byId[id]);
  else if (MA.byId[id]) await drawMACo(MA.byId[id]);
  else drawFinder(id === "cases");
}

// ---------------------------------------------------------------- 画面: 条件で探す
const MA_COND = {
  dispersed: ["安定株主が少ない（散らばっている）", c => !!c.dispersed || (c.stable != null && c.stable < 0.2), "jp"], fund: ["ファンドが入っている", c => c.fund >= 0.03, "jp"], act: ["物言う株主がいる", c => c.act > 0, "jp"],
  pbr: ["PBR1倍割れ", c => c.pbr != null && c.pbr < 1], cash: ["現金が豊富", c => c.cashR >= 0.3], payout: ["配当性向10%未満", c => c.ni > 0 && c.payout != null && c.payout < 0.1],
  est: ["非上場だけ", c => maUnlisted(c), "jp"], black: ["黒字", c => c.ni > 0], grow: ["売上が年5%以上伸びている", c => c.g >= 0.05], noparent: ["親会社がいない", c => !c.parent, "jp"], parent: ["親会社がいる", c => !!c.parent, "jp"],
};
const MA_SIZE = { all: ["すべて", 0, Infinity], xs: ["20億円未満", 0, 2e9], s: ["20〜100億円", 2e9, 1e10], m: ["100〜500億円", 1e10, 5e10], l: ["500〜3,000億円", 5e10, 3e11], xl: ["3,000億〜1兆円", 3e11, 1e12], xxl: ["1兆円以上", 1e12, Infinity] };
const MA_SORT = { takeover: ["買収されやすい順", c => c.takeover ?? -1], pbr: ["PBRが低い順", c => c.pbr == null ? -1e9 : -c.pbr], cash: ["現金が多い順（時価総額比）", c => c.cashR ?? -1], big: ["時価総額が大きい順", c => c.capY], small: ["時価総額が小さい順", c => -c.capY], g: ["売上の伸びが大きい順", c => c.g ?? -9], m: ["利益率が高い順", c => c.m ?? -9] };
const maState = { on: new Set(["black", "noparent"]), sec: "all", size: "all", sort: "takeover", shown: 30 };
function maPreset(s) { // find:dispersed,fund;2050
  const [conds, sec] = s.split(";");
  maState.on = new Set(conds.split(",").filter(k => MA_COND[k])); maState.sec = MA.O.sectors[sec] || MA.O.subs[sec] ? sec : "all"; maState.size = "all"; maState.sort = "takeover"; maState.shown = 30;
}
function maFind() {
  const S = maState, [, lo, hi] = MA_SIZE[S.size], conds = [...S.on].map(k => MA_COND[k]);
  return MA.rows.filter(c => mkOn(c.market) && (S.sec === "all" || c.sec === S.sec || c.sub === S.sec) && c.capY >= lo && c.capY < hi && conds.every(([, f, only]) => only && c.market !== only ? false : f(c)))
    .sort((a, b) => MA_SORT[S.sort][1](b) - MA_SORT[S.sort][1](a) || b.capY - a.capY);
}
function drawFinder(toCases) {
  const S = maState, O = MA.O;
  const noJp = MK !== "jp" && MK !== "all"; // 株主に関する条件は日本の会社だけ
  if (noJp) Object.keys(MA_COND).forEach(k => MA_COND[k][2] === "jp" && S.on.delete(k));
  const P = MA_CASES.premium;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ M&A</span></nav>
    <section class="ind-hero"><h1>買収先を、サクッと探して試算する。</h1>
      <p class="lead">会社を選ぶと、買いそうな会社・買うとよさそうな会社・買い方が出ます。2社を選べば、払う金額と買った後の利益まで計算します。</p></section>
    <section class="panel ma-start"><div id="ma-p1"></div><p class="muted small">例: ${["JP_1928", "JP_6770", "JP_5703", "JP_6330"].filter(i => MA.byId[i]).map(i => `<a href="#ma=${i}">${esc(maName(MA.byId[i]))}</a>`).join("　")}</p></section>
    <section class="panel">
      <div class="panel-head"><div><h2>条件で探す</h2><p class="muted">押した条件をすべて満たす会社だけが残ります。</p></div></div>
      <div class="chips" id="ma-conds">${Object.entries(MA_COND).filter(([k, x]) => !(noJp && x[2] === "jp") && !(MK === "tw" && k === "cash") && !(MK === "eu" && k === "pbr")).map(([k, [l]]) => `<button type="button" class="chip" data-c="${k}" aria-pressed="${S.on.has(k)}">${esc(l)}</button>`).join("")}</div>
      <div class="ma-sel"><label>業種<select id="ma-sec"><option value="all">すべて</option><optgroup label="建設を細かく">${Object.entries(O.subs).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</optgroup><optgroup label="東証33業種">${Object.entries(O.sectors).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</optgroup></select></label>
        <label>時価総額<select id="ma-size">${Object.entries(MA_SIZE).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
        <label>並べ方<select id="ma-sort">${Object.entries(MA_SORT).filter(([k]) => !(noJp && k === "takeover") && !(MK === "tw" && k === "cash") && !(MK === "eu" && k === "pbr")).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join("")}</select></label></div>
      <p id="ma-n" aria-live="polite"></p><div class="tbl-wrap"><table id="ma-tbl"></table></div><div id="ma-more"></div>
      <p class="note">「買う金額」は時価総額に3割上乗せして全株を買う場合の目安。非上場の会社は株価が無いため、純資産に同業の上場企業のPBR中央値を掛けた推定額（上乗せなし）で、買収されやすさとPBRは出していません。非上場の多くは官報の決算公告の数字で、業種は会社名などからの推定です。現金は時価総額に対する割合（金融業は対象外）。${MK === "jp" ? "" : "米国・欧州・台湾の会社は大株主の持ち分が分からないため、株主に関する条件を押すと日本の会社だけになります。"}${MK === "eu" || MK === "all" ? `欧州の会社は株価のデータが無いため、時価総額は${euHow()}の推定で、PBRは出していません。伸びは前の年からの変化です。` : ""}${MK !== "tw" && MK !== "all" ? "" : `台湾の会社の${twBasis()}、伸びは3年平均ではなく今年の前年同期比、現金はデータなしです。`}「安定株主が少ない」は、大株主の上位10名のうち事業会社・創業家・持株会などの持ち分が合わせて20%未満か、上位10名を合わせても30%未満の会社です。買収されやすさは株主構成・PBRなどからの目安（0〜100点）です。</p>
    </section>
    <section class="panel" id="ma-cases"><div class="panel-head"><div><h2>最近の実例に学ぶ</h2><p class="muted">事業会社が買い手になった例。建設・住宅を中心に選んでいます。${P ? `上乗せの相場: ${esc(P.text)}（<a href="${esc(P.url)}" target="_blank" rel="noopener">${esc(P.src)}</a>）。` : ""}</p></div></div>${maCaseHtml(MA_CASES.cases)}</section>
    ${maNote()}`;
  if (noJp && S.sort === "takeover") S.sort = "pbr";
  if (MK === "eu") { S.on.delete("pbr"); if (S.sort === "pbr") S.sort = "big"; }
  if (MK === "tw") { S.on.delete("cash"); if (S.sort === "cash") S.sort = "pbr"; }
  maPick($("#ma-p1"), { label: "会社を選ぶ", placeholder: "会社名か証券コード（例: 積水ハウス）", onpick: c => location.hash = "ma=" + c.id });
  const draw = () => {
    const L = maFind();
    $("#ma-n").innerHTML = `<b>${L.length.toLocaleString("ja-JP")}社</b>が当てはまります${L.length ? "" : "。条件を1つ外すか、業種・時価総額を広げてみてください"}`;
    $("#ma-tbl").innerHTML = `<thead><tr><th class="l">会社</th><th>買収されやすさ</th><th>時価総額</th><th>買う金額</th><th>安定株主</th><th>ファンド</th><th>PBR</th><th>現金</th><th>利益率</th><th>伸び(3年)</th></tr></thead><tbody>${L.slice(0, S.shown).map(c =>
      `<tr class="link" data-id="${c.id}"><td class="l"><a href="#ma=${c.id}"><i class="dot ${c.market}"></i>${esc(maName(c))}</a>${c.est ? ` <span class="tag">${maUnlisted(c) ? "非上場・" : ""}推定</span>` : ""}${c.live ? ' <span class="tag">買収手続き中</span>' : ""}${c.act > 0 ? ' <span class="tag">物言う株主</span>' : ""}</td><td>${c.takeover ?? "—"}</td><td>${maUnlisted(c) ? "—" : maYen(c.cap, c.cur)}</td><td>${maYen(c.cap * (1 + maPrem(c)), c.cur)}</td><td>${pct(c.stable)}</td><td>${c.fund ? pct(c.fund) : "—"}</td><td>${c.pbr != null ? c.pbr.toFixed(2) + "倍" : "—"}</td><td>${c.cashR != null ? pct(c.cashR) : "—"}</td><td>${pct(c.m)}</td><td class="${cls(c.g)}">${signPct(c.g)}</td></tr>`).join("")}</tbody>`;
    $("#ma-more").innerHTML = L.length > S.shown ? `<button type="button" class="btn-soft">もっと見る</button>` : "";
    const b = $("#ma-more button"); if (b) b.onclick = () => { S.shown += 50; draw(); };
    $$("#ma-tbl tr.link").forEach(tr => tr.onclick = e => { if (!e.target.closest("a")) location.hash = "ma=" + tr.dataset.id; });
  };
  $$("#ma-conds [data-c]").forEach(b => b.onclick = () => { const k = b.dataset.c, on = !S.on.has(k);
    on ? S.on.add(k) : S.on.delete(k);
    if (on && k === "parent") S.on.delete("noparent"); if (on && k === "noparent") S.on.delete("parent");
    $$("#ma-conds [data-c]").forEach(x => x.setAttribute("aria-pressed", String(S.on.has(x.dataset.c)))); S.shown = 30; draw(); });
  for (const k of ["sec", "size", "sort"]) { const el = $("#ma-" + k); el.value = S[k]; el.onchange = () => { S[k] = el.value; S.shown = 30; draw(); }; }
  draw();
  if (toCases) $("#ma-cases").scrollIntoView(); else window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 画面: 会社ごと
const maKpis = c => `<div class="sim-base">${maUnlisted(c) ? `<div><span>全株を買う目安（推定）</span><b>${maYen(c.cap, c.cur)}</b></div><div><span>純資産</span><b>${maYen(c.eq, c.cur)}</b></div>` : `<div><span>時価総額${c.est ? "（推定）" : c.pd ? `（${priceWhen(c.pd, c.market)}）` : ""}</span><b>${maYen(c.cap, c.cur)}</b></div><div><span>全株を買う目安${maPrem(c) ? "（3割上乗せ）" : ""}</span><b>${maYen(c.cap * (1 + maPrem(c)), c.cur)}</b></div>`}
  <div><span>売上</span><b>${c.rev == null ? "公告に無し" : maYen(c.rev, c.cur)}</b></div><div><span>純利益</span><b class="${c.ni < 0 ? "neg" : ""}">${maYen(c.ni, c.cur)}</b></div>${c.est ? (maUnlisted(c) ? "" : `<div><span>純資産</span><b>${maYen(c.eq, c.cur)}</b></div>`) : `<div><span>PBR・PER</span><b>${c.pbr != null ? c.pbr.toFixed(2) : "—"}・${c.per != null ? c.per.toFixed(1) : "—"}倍</b></div>`}
  ${c.takeover != null ? `<div><span>買収されやすさ</span><b>${c.takeover}点</b></div>` : ""}</div>`;
const maLive = c => c.market === "tw" ? `<p class="ma-live">${esc(maName(c))}の${esc(twBasis())}です。手元の現金は公開データに無いため、買い手になるときは全額を借りる計算にしています。</p>` : c.market === "eu" ? `<p class="ma-live">${esc(euEstNote(c))}</p>` : c.est ? `<p class="ma-live">${esc(maName(c))}は上場していないため、株価がありません。値段は「純資産 × 同じ業種の上場企業のPBR中央値（${c.estPbr.toFixed(2)}倍）」で見積もった推定で、実際の交渉では大きく変わります。</p>` : c.live ? `<p class="ma-live">この会社は、${esc(c.live.buyer)}による買収の手続きが進んでいます（${esc(c.live.deal)}）。${maHot(c) ? "株価がすでに買収の条件に引っぱられているため、上乗せなしで計算しています。" : "下の試算は発表より前の株価を使っているので、実際の条件とは違います。"}<a href="${esc(c.live.url)}" target="_blank" rel="noopener">出典</a></p>` : "";
const maCand = (fs, side, me) => fs.length ? `<ol class="ma-cand">${fs.map(f => { const c = f[side]; return `<li><div class="ma-ch"><a href="#ma=${c.id}"><i class="dot ${c.market}"></i><b>${esc(maName(c))}</b></a><span class="ma-s" title="相性の目安（100点満点）">${f.s}<small>点</small></span></div>
    <p class="small muted">${maUnlisted(c) ? "非上場・推定額" : c.est ? "時価総額（推定）" : "時価総額"} ${maYen(c.cap, c.cur)}${c.rev != null ? `・売上 ${maYen(c.rev, c.cur)}` : `・純利益 ${maYen(c.ni, c.cur)}`}</p><ul>${f.why.slice(0, 4).map(w => `<li>${esc(w)}</li>`).join("")}${f.care.slice(0, 2).map(w => `<li class="care">${w}</li>`).join("")}</ul>
    <a class="ma-go" href="#ma=${f.t.id}&by=${f.b.id}">この組み合わせを試算 →</a></li>`; }).join("")}</ol>` : `<p class="muted">条件に合う会社が見つかりませんでした。${MK === "all" ? "" : "右上の国の切り替えを「全体」にすると、ほかの国の会社も候補に入ります。"}</p>`;
async function maPlanOf(c) { // 会社ページ・質問欄と同じ「買い方」
  if (c.market === "tw") return maPlanTw(c);
  if (c.market === "eu") return maPlanEu(c);
  const id = encodeURIComponent(c.id);
  const [v, R, seg, sect] = await Promise.all([getJSON(`data/u/view/${id}.json`), c.market === "jp" ? getJSON(`data/u/rel/${id}.json`) : null, getJSON(`data/u/seg/${id}.json`), loadSect(c.sec), loadPrices()]);
  return v ? maPlan(v, c.est ? (await loadUnl()).byId[c.id] : sect?.[c.id], R, valuation(v, PRICES), seg) : null;
}
const maSimilar = keys => MA_CASES.cases.filter(c => c.how.some(h => keys.includes(h))).sort((a, b) => b.how.filter(h => keys.includes(h)).length - a.how.filter(h => keys.includes(h)).length).slice(0, 4);
async function drawMACo(c) {
  const want = location.hash;
  const [B, T, P, H, W] = await Promise.all([maBuyers(c.id), maTargets(c.id), maPlanOf(c), maDeepOf(c.id), c.market === "us" ? getJSON(`data/u/holders/${encodeURIComponent(c.id)}.json`) : null]);
  if (location.hash !== want) return;
  document.title = `${maName(c)}のM&A | ${SITE}`;
  const n = esc(maName(c)), place = maPlace();
  const keys = P ? P.methods.slice(0, 2).map(m => m.key) : [];
  let nb = 6, nt = 6;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ <a href="#ma">M&A</a> /</span><span>${n}</span></nav>
    <section class="sim-hero"><h1>${n}のM&A</h1><p class="chips"><a class="chip" href="#ma=${c.id}" data-to="ma-b">買いそうな会社</a>${maUnlisted(c) ? "" : `<a class="chip" href="#ma=${c.id}" data-to="ma-t">${n}が買うなら</a>`}<a class="chip" href="#ma=${c.id}" data-to="ma-how">買い方</a>${H ? `<a class="chip" href="#ma=${c.id}" data-to="ma-hist">これまでのM&A</a>` : ""}<a class="chip" href="#co=${c.id}">会社ページ</a></p>${maLive(c)}${maKpis(c)}</section>
    <section class="panel ma-start"><div id="ma-p1"></div><div id="ma-p2"></div></section>
    ${H ? `<section class="panel" id="ma-hist"><h2>${n}のM&Aの歩み</h2>${maDeepHtml(H, Infinity, c.market === "us")}</section>` : ""}
    ${W ? `<section class="panel" id="ma-hold"><h2>${n}の大株主（機関投資家）</h2><div class="qcard">${usHoldList(W, 10)}${W.moves?.length || W.acts?.length ? `<h3>この3か月の動き</h3><ul class="qwhy">${(W.acts || []).map(a => `<li><b>物言う株主の${esc(a.label)}</b>が ${pct(a.ratio)} を持っています。</li>`).join("")}${usMoves(W)}</ul>` : ""}${usHoldNote(W)}</div></section>` : ""}
    <section class="panel" id="ma-b"><div class="panel-head"><div><h2>${n}を買いそうな会社</h2><p class="muted">${place}の上場会社から、事業の近さ・払えるか・すでにある出資を点数にして並べました。国は画面右上で切り替えられます。</p></div></div><div class="body"></div></section>
    <section class="panel" id="ma-t"${maUnlisted(c) ? " hidden" : ""}><div class="panel-head"><div><h2>${n}が買うとよさそうな会社</h2><p class="muted">同じ見方に、相手の買いやすさ（株主の散らばり・ファンド・PBR）を足して並べました。</p></div></div><div class="body"></div></section>
    <section class="panel" id="ma-how"><h2>${n}を買うなら、この買い方</h2>${P ? maHtml(P) : '<p class="muted">データがありません。</p>'}</section>
    ${keys.length ? `<section class="panel"><h2>似た買い方の実例</h2>${maCaseHtml(maSimilar(c.market === "us" ? ["merger"] : keys))}<p class="qa-more"><a href="#ma=cases">実例をすべて見る →</a></p></section>` : ""}
    ${maNote()}`;
  $$("[data-to]").forEach(a => a.onclick = e => { e.preventDefault(); $("#" + a.dataset.to).scrollIntoView({ behavior: "smooth" }); });
  maPick($("#ma-p1"), { label: `${maName(c)}を買う会社を選んで試算`, placeholder: "買い手の会社名", onpick: x => x.id !== c.id && (location.hash = `ma=${c.id}&by=${x.id}`) });
  maPick($("#ma-p2"), { label: `${maName(c)}が買う相手を選んで試算`, placeholder: "相手の会社名", onpick: x => x.id !== c.id && (location.hash = `ma=${x.id}&by=${c.id}`) });
  const draw = () => {
    for (const [sel, fs, k, side] of [["#ma-b", B, nb, "b"], ["#ma-t", T, nt, "t"]]) {
      $(sel + " .body").innerHTML = maCand(fs.slice(0, k), side, c) + (fs.length > k ? `<button type="button" class="btn-soft">もっと見る</button>` : "");
      const b = $(sel + " .body > button"); if (b) b.onclick = () => { side === "b" ? nb += 6 : nt += 6; draw(); };
    }
  };
  draw();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 画面: 2社の試算
function maCautions(b, t, d, held, p) {
  const out = [], to = p.stake / 100;
  if (t.parent && held < 0.5) out.push(`${maName(t)}には親会社（${nfk(t.parent)}）がいます。親会社が売ると決めない限り、進みません。`);
  if (t.takeover != null && t.takeover < 35 && !t.parent && held < 0.2) out.push(`安定株主が多く、買収されやすさは${t.takeover}点と低めです。まず提携や少しの出資から入るのが現実的です。`);
  if (t.act > 0) out.push(`物言う株主が${pct(t.act)}を持っています。売り手になってくれる一方、価格の引き上げを求められやすくなります。`);
  if (t.ni < 0) out.push("相手は直近の決算が赤字です。立て直しの計画がないと、買い手の利益を減らします。");
  if (d.price * (FX[b.cur] ?? 1) > b.capY) out.push("買う金額が買い手の時価総額を超えています。現金だけで買うのは難しく、自社の株を使うか、事業だけを買う形が現実的です。");
  if (b.market === "jp" && t.market === "jp") {
    if (b.revY > 2e10 && t.revY > 5e9 && ((held <= 0.2 && to > 0.2) || (held <= 0.5 && to > 0.5))) out.push("売上の規模から、公正取引委員会への事前の届出が必要になりそうです（国内売上が買い手のグループで200億円超、相手で50億円超のとき。ここでは連結の売上で見ています）。");
    if (t.est) out.push("値段は、純資産と上場同業のPBRから見積もった推定です。非上場の株は売りにくいぶん安く、支配権がつくぶん高くなることがあり、決まるのは交渉です。", t.kk ? "決算公告は要旨だけで、借入の内訳・土地の含み損益・簿外の債務は分かりません。買う前の調査（デューデリジェンス）が上場企業より重くなります。" : "非上場でも有価証券報告書を出している会社なので、株をまとめて買うときは公開買付け（TOB）が必要になることがあります。");
    else if (to > 0.3 && held < 0.5) out.push("持ち株が30%を超える買い方なので、原則として公開買付け（TOB）が必要です。");
  } else if (t.market === "tw") {
    if (to >= 0.2 && held < 0.2) out.push("50日以内に台湾の上場会社の株を20%以上取得するときは、公開買付けが必要です。");
    if (b.market !== "tw") out.push("海外の会社が台湾の上場会社の株を10%以上取得するときは、経済部の投資審議司の許可が前もって必要です。為替でも買う金額が変わります。");
  } else if (t.market === "eu") out.push(...euCautions(b, t, to, held));
  else if (b.market === "jp") out.push("米国の会社を買うときは、独占禁止法（HSR法）の届出に加え、事業の内容によっては対米外国投資委員会（CFIUS）の審査があります。為替でも買う金額が変わります。");
  else if (t.market === "jp") out.push("海外の会社が日本の会社を買うときは、業種によって外為法の事前届出が必要です。");
  if (b.market === "tw" || t.market === "tw") out.push(`台湾の会社の${twBasis()}です。季節で売上が大きく動く会社では、実際の1年分とずれます。`);
  if (b.sec === t.sec && b.market === t.market) {
    const all = MA.rows.filter(c => !maUnlisted(c) && c.sec === b.sec && c.market === b.market).reduce((s, c) => s + c.revY, 0), sh = (b.revY + t.revY) / all;
    if (sh >= 0.25) out.push(`2社を合わせると、${mkt(b.market)}の上場${MA.O.sectors[b.sec]}の売上の${Math.round(sh * 100)}%になります。独占禁止法の審査が長引くおそれがあります。`);
  }
  if (b.fin) out.push("金融業は自己資本の規制があるため、借入や現金の見方がほかの業種と違います。ここでの借入の重さは参考程度にご覧ください。");
  if (d.gw != null && d.gw < 0) out.push("純資産より安く買う計算です。帳簿の資産に、値下がりや売りにくいものが含まれていないかを確かめる必要があります。");
  return out;
}
const maRank = (b, t, rev, had) => { const L = MA.rows.filter(c => !maUnlisted(c) && c.sec === b.sec && c.market === b.market && c.id !== b.id), r = x => c => c.revY > x;
  return { from: L.filter(r(b.revY)).length + 1, to: L.filter(c => c.id !== t.id || had).filter(r(rev * (FX[b.cur] ?? 1))).length + 1 }; };
async function drawDeal(b, t) {
  const want = location.hash, { by } = await maHeld(t.id);
  if (location.hash !== want) return;
  const held = by[b.id] || 0, p = maDefaults(b, t), nb = maName(b), nt = maName(t);
  document.title = `${nb}が${nt}を買収したら | ${SITE}`;
  const F = [["prem", t.est ? "推定額への上乗せ" : "株価への上乗せ", "%", 0, 100, 5], ["stake", "買った後の持ち株", "%", 34, 100, 1], ["syn", "相乗効果（相手の売上に対する利益の増加）", "%", 0, 15, 0.5], ["stock", "自社の株で払う割合", "%", 0, 100, 5],
    ["cash", "手元の現金を使う割合", "%", 0, 100, 5], ["rate", "借入の金利", "%", 0, 10, 0.1], ["years", "のれんの償却年数（0＝償却しない）", "年", 0, 20, 1], ["want", "求める利回り", "%", 1, 15, 0.5]].filter(f => !((b.fin || b.cash == null) && f[0] === "cash") && !(b.est && f[0] === "stock") && !(t.rev == null && f[0] === "syn"));
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ <a href="#ma">M&A</a> / <a href="#ma=${t.id}">${esc(nt)}</a> /</span><span>試算</span></nav>
    <section class="sim-hero"><h1>${esc(nb)}が${esc(nt)}を買収したら</h1>${held >= 0.005 ? `<p class="muted">${esc(nb)}はすでに${esc(nt)}の${pct(held)}を持っています。残りを買う計算です。</p>` : ""}${maLive(t)}<div id="ma-v" aria-live="polite"></div></section>
    <div class="ma-deal"><section class="panel ma-in"><h2>条件を動かす</h2>${F.map(([k, l, u, lo, hi, st]) => `<label><span>${esc(l)}<output id="o-${k}"></output></span><input type="range" data-k="${k}" data-u="${u}" min="${lo}" max="${hi}" step="${st}" value="${p[k]}"></label>`).join("")}
      <p><button type="button" class="btn-soft" id="ma-reset">初めの条件に戻す</button></p></section>
    <section class="panel" id="ma-out"></section></div>
    <section class="panel"${b.est || t.rev == null ? " hidden" : ""}><h2>上乗せと相乗効果で、1株利益はどう変わる？</h2><p class="muted small">縦は${t.est ? "推定額" : "株価"}への上乗せ、横は相乗効果。ほかの条件は上のスライダーのままです。</p><div class="tbl-wrap" id="ma-grid"></div></section>
    <section class="panel"><h2>気をつけたいこと</h2><ul class="points" id="ma-care"></ul></section>
    <section class="panel ma-start"><div id="ma-p1"></div><div id="ma-p2"></div><p class="chips"><a class="chip" href="#ma=${b.id}&by=${t.id}">買い手と相手を入れ替える</a><a class="chip" href="#ma=${t.id}">${esc(nt)}の買い手候補と買い方</a><a class="chip" href="#co=${b.id}">${esc(nb)}の会社ページ</a><a class="chip" href="#co=${t.id}">${esc(nt)}の会社ページ</a></p></section>
    <p class="note">買った効果が1年分そろったときの姿です。相手の利益は直近の通期のまま続くとし（「元が取れるまで」だけは、3年後までの利益の予測を入れ、4年目からは3年後の利益が続くとしています）、${b.cur !== t.cur ? `通貨は1${esc(b.cur === "JPY" ? t.cur : b.cur)}＝${FX[b.cur === "JPY" ? t.cur : b.cur]}円の目安で換算し、` : ""}金利は期間中一定、のれんは「払う金額−相手の純資産」で計算しています。${b.amort ? "日本基準の会社は、のれんを20年以内で毎年費用にします（ここでは初め10年）。" : "買い手は国際基準か米国基準なので、のれんは毎年の費用にせず、価値が下がったときに損失を出します。"}特別損益で直近の純利益がぶれている会社は、結果も大きくぶれます。</p>${maNote()}`;
  const M = v => moneyU(v, b.cur), eps = v => v == null ? "—" : b.cur === "JPY" ? v.toFixed(1) + "円" : b.cur === "TWD" ? v.toFixed(2) + "台湾ドル" : CUR_JA[b.cur] ? v.toFixed(2) + CUR_JA[b.cur] : "$" + v.toFixed(2);
  const draw = () => {
    const d = maDeal(b, t, held, p), [ttl, lv, msg] = maVerdict(d, p), rk = maRank(b, t, d.rev, d.had);
    F.forEach(([k, , u]) => $("#o-" + k).textContent = (k === "years" && !p[k] ? "償却しない" : p[k] + u));
    $("#ma-v").innerHTML = `<p class="ma-verdict"><span class="qlvl ${lv}">${ttl}</span>${esc(msg)}</p>`;
    const row = (l, x, y, f = M) => `<tr><td class="l">${l}</td><td>${f(x)}</td><td>${f(y)}</td><td class="${x > 0 ? cls(y - x) : ""}">${x > 0 && y != null ? signPct(y / x - 1) : "—"}</td></tr>`;
    const parts = [["手元の現金", d.cashUse, "op"], ["借入", d.debt, "us"], ["自社の株", d.stock, "ni"]].filter(x => x[1] > 0);
    const kp = (l, v, s) => `<div><span>${l}</span><b>${v}</b><em>${s}</em></div>`;
    $("#ma-out").innerHTML = `<h2>結果</h2><div class="sim-base ma-res">
      ${kp("払う金額", M(d.price), `買い手の${b.est ? "推定額" : "時価総額"}の${Math.round(d.price / b.cap * 100)}%`)}
      ${kp("元が取れるまで", d.payback == null ? "取れない" : d.payback > 99 ? "99年超" : d.payback.toFixed(1) + "年", `今の利益での利回り ${pct(d.yld)}（求める利回り ${p.want}%）`)}
      ${kp("1株利益の変化", d.epsUp == null ? "—" : `<i class="${cls(d.epsUp)}">${signPct(d.epsUp)}</i>`, `${eps(d.eps0)} → ${eps(d.eps1)}`)}
      ${kp("新しい借入", M(d.debt), d.debt > 0 ? `${isFinite(d.debtYears) && b.ocf != null ? `返すのに約${d.debtYears.toFixed(1)}年分の営業CF` : "返す力は営業CFのデータが無く不明"}${d.de != null ? `・自己資本の${d.de.toFixed(2)}倍` : ""}` : "借入なし")}</div>
      <div class="ma-pay" aria-hidden="true">${parts.map(([, v, k]) => `<i class="p-${k}" style="width:${v / d.price * 100}%"></i>`).join("")}</div><p class="qleg ma-leg">${parts.map(([l, v, k]) => `<span><i class="p-${k}"></i>${l} ${M(v)}</span>`).join("")}</p>
      <ul class="points"><li><b>払ってよい上限</b><span>${d.maxPrem == null || d.earn <= 0 ? "相手が利益を出していないため、今の条件では求める利回りに届く価格がありません。" : d.maxPrem < 0 ? `求める利回り${p.want}%なら、${t.est ? "推定額" : "今の株価"}より${pct(-d.maxPrem)}安くないと見合いません。` : `求める利回り${p.want}%なら、${t.est ? "推定額" : "株価"}への上乗せは${Math.round(d.maxPrem * 100)}%までです。`}</span></li>
      <li><b>必要な相乗効果</b><span>${d.needSyn > 0 ? `この金額に見合うには、年${M(d.needSyn)}${d.synPct != null ? `（相手の売上の${pct(d.synPct)}）` : ""}の利益の上積みが要ります。` : "相手の今の利益だけで、求める利回りに届きます。"}</span></li>
      <li><b>のれん</b><span>${d.gw == null ? "相手の純資産が分からず計算できません。" : d.had ? "すでに子会社なので、のれんは増えません（差額は買い手の純資産から引かれます）。" : d.gw < 0 ? `純資産より${M(-d.gw)}安く買えます（負ののれん）。` : `純資産を超えて払う分は${M(d.gw)}。${d.amort ? `毎年${M(d.amort)}が費用になります。` : "毎年の費用にはなりませんが、業績が悪くなると一度に損失が出ます。"}`}</span></li>
      ${d.rev == null ? "" : `<li><b>業界での位置</b><span>${rk.to < rk.from ? `売上で${mkt(b.market)}の${esc(MA.O.sectors[b.sec])}${rk.from}位から${rk.to}位に上がります。` : `売上は${mkt(b.market)}の${esc(MA.O.sectors[b.sec])}で${rk.from}位のままです。`}</span></li>`}${d.newSh ? `<li><b>株主の入れ替わり</b><span>相手の株主が、買った後の${esc(nb)}の${pct(d.dilute)}を持つことになります。</span></li>` : ""}</ul>
      <div class="tbl-wrap"><table><thead><tr><th class="l"></th><th>買う前</th><th>買った後</th><th>変化</th></tr></thead><tbody>${d.rev != null ? row("売上", b.rev, d.rev) : ""}${d.op != null ? row("営業利益（無ければ税引前）", b.op, d.op) : ""}${row("純利益", b.ni, d.ni)}${row("1株利益", d.eps0, d.eps1, eps)}</tbody></table></div>`;
    const ps = [10, 20, 30, 40, 50], ss = [0, 1, 2, 3, 5];
    $("#ma-grid").innerHTML = `<table class="ma-g"><thead><tr><th class="l">上乗せ＼相乗効果</th>${ss.map(s => `<th>${s}%</th>`).join("")}</tr></thead><tbody>${ps.map(q => `<tr><td class="l">+${q}%（${M(maDeal(b, t, held, { ...p, prem: q }).price)}）</td>${ss.map(s => { const x = maDeal(b, t, held, { ...p, prem: q, syn: s }).epsUp; return `<td class="${x > 0 ? "g-p" : x < 0 ? "g-n" : ""}">${signPct(x)}</td>`; }).join("")}</tr>`).join("")}</tbody></table>`;
    const cs = maCautions(b, t, d, held, p);
    $("#ma-care").innerHTML = (cs.length ? cs : ["数字の上で特に目立つ注意点はありません。"]).map(c => `<li><span>${esc(c)}</span></li>`).join("");
  };
  const inputs = $$(".ma-in input");
  inputs.forEach(i => i.oninput = () => { p[i.dataset.k] = +i.value; draw(); });
  $("#ma-reset").onclick = () => { Object.assign(p, maDefaults(b, t)); inputs.forEach(i => i.value = p[i.dataset.k]); draw(); };
  maPick($("#ma-p1"), { label: "買い手を変える", placeholder: nb, onpick: x => x.id !== t.id && (location.hash = `ma=${t.id}&by=${x.id}`) });
  maPick($("#ma-p2"), { label: "相手を変える", placeholder: nt, onpick: x => x.id !== b.id && (location.hash = `ma=${x.id}&by=${b.id}`) });
  draw();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 米国の会社を買う方法（app.js の maPlan から呼ぶ）
function maPlanUS(v, val, seg) {
  const cap = val?.cap, cur = val?.cur || v.currency, capY = cap != null ? toYen(cap, cur) : null, yen = x => moneyIn(x, cur, "JPY").replace(/^約/, ""), M = [];
  const segN = (seg?.items || []).filter(x => x.sales > 0).length;
  const add = (key, fit, name, how, why, care) => M.push({ key, fit, name, how, why: why.filter(Boolean), care });
  add("merger", 3, "合併契約で一度に100%を買う（現金の合併）", "米国に作った子会社を相手と合併させ、相手の株主に現金を渡します。相手の取締役会が賛成し、株主総会で承認されれば、反対した株主の分も含めて全株が手に入ります。",
    [cap != null ? `全株なら約 ${yen(cap * (1 + MA_PREM))}（3割上乗せの目安）` : "", "米国の上場会社を買うときに広く使われる形で、積水ハウスのM.D.C.や住友林業のTri Pointeもこの形"], "相手の取締役会は、契約後により高い提案が来れば乗り換えられるのが普通で、そのときは違約金を受け取って終わります。株主からの訴訟も起きやすい国です。");
  add("tob", capY != null && capY < 1e12 ? 2 : 1, "公開買付け（テンダーオファー）のあとに合併", "株主から直接株を買い集め、過半数などの条件を満たしたら、残りを合併で取り込みます。", ["株主総会を待たずに済むので、合併だけの形より早く終えやすい"], "独占禁止法などの審査が長引く案件では、早さの利点がなくなります。");
  if (capY != null && capY >= 3e11) add("stock", 2, "自社の株で払う（株式対価の合併）", "現金の代わりに買い手の株を渡します。", [`時価総額が ${yen(cap)} と大きく、現金だけだと負担が重い`], "日本の会社が自社の株を米国の株主に渡すには、米国証券取引委員会（SEC）への登録が必要になることが多く、手間と費用が大きくなります。");
  if (capY != null && (capY >= 1e12 || segN >= 3)) add("carve", 2, "欲しい事業・子会社だけ買う", "会社全体ではなく、必要な事業や地域の子会社だけを買います。", [segN >= 3 ? `事業が ${segN} つに分かれていて、切り出しやすい事業がありえる` : "", capY >= 1e12 ? `会社全体は ${yen(cap)} と大きい` : ""], "本社に頼っていた仕組み（経理・ITなど）を、買った後に自前で用意する必要があります。");
  M.sort((a, b) => b.fit - a.fit);
  return { methods: M, cap, capY, caution: "米国でも、上場会社の株を5%を超えて持つと開示が必要です。日本の会社が買うときは、独占禁止法（HSR法）の届出や、事業によっては対米外国投資委員会（CFIUS）の審査があります。" };
}

// ---------------------------------------------------------------- 質問欄（ask.js の answerQuestion から先に呼ばれる）。当てはまらなければ null
const MA_WORDS = /いくらで買った|プレミアムの相場|tobの(相場|事例|実例)|買収|買い手|買いそう|買ってくれ|買うなら|買うとしたら|買ったら|m&a|エムアンドエー|合併|経営統合|売却先|売り先|傘下|子会社化/;
const MA_BUYER_Q = /買い手|買いそう|買ってくれ|売却先|売り先|売るなら|(に|から)買収され|買収(する|しそう|できる)(会社|企業|の)(は|って|どこ|を)?|を(買収|買う)(するなら|なら|としたら|するとしたら)(どこ|どの|だれ|誰)/;
const MA_TARGET_Q = /買収(先|候補)|(が|は)(買収|買う)(するなら|なら|としたら|するとしたら)|どこを買|何を買|買うべき会社|買うといい/;
async function ansMA(q, P, scopes, base) {
  const s = qn(q);
  if (!MA_WORDS.test(s) || /積極的|買収に熱心/.test(s)) return null;
  // 「買収されやすい建設会社は？」などの順位は ask.js の指標（takeover）で答える
  if (P.met.some(m => m.key === "takeover") && !P.cos.length && !/相場|プレミアム/.test(s)) return null;
  if (!await loadMA()) return null;
  const linkSrc = "決算と株価から、その場で計算した目安", note = `<p class="qa-note">機械的に出した目安で、実際の買収の動きを示すものではありません。</p>`;
  // 「大和ハウスがフジタを買収した時の金額は？」— もう済んだ M&A は、試算ではなく実際の中身で答える
  if (P.cos.length && /(買収|買っ|子会社化|売却|売っ|出資|提携)/.test(s) && !/したら|買ったら/.test(s)) for (const id of P.cos) {
    const H = await maDeepOf(id), d = H?.deals?.find(d => { const t = qn(d.target.replace(/（.*/, "").trim()); return t.length > 1 && s.includes(t) && !qn(maName(MA.byId[id] || { name: "" })).includes(t); });
    if (d) return { a: `**${maName(MA.byId[id] || { name: UMAP[id]?.[1] || "" })}と${d.target}（${maYm(d.date)}・${d.side}）**\n${[d.stake && `持ち分 ${d.stake}`, d.price && `金額 ${d.price}`].filter(Boolean).join("、") || "金額は、見つけた資料に書かれていません"}。${d.deal}。${d.after ? `その後: ${d.after}。` : ""}`,
      html: maDeepHtml({ deals: [d], read: H.read }, Infinity, id.startsWith("US_")) + more(`#ma=${id}`, "ほかの M&A も見る"), src: d.src };
  }
  if (/事例|実例|実績|過去|これまで|最近|歩み|歴史|履歴|一覧|相場|プレミアム|(を|に)買収(した|してき)|買収した(会社|企業|先|の)|どんな(会社|企業)を買/.test(s) && P.cos.length < 2) {
    const one = P.cos[0] || (!scopes.length && base.co) || null, H = one && !/相場|プレミアム/.test(s) ? await maDeepOf(one) : null;
    if (H) { const bs = (H.deals || []).filter(d => d.side === "買った");
      return { a: `**${maName(MA.byId[one] || UMAP[one] ? { name: MA.byId[one]?.name ?? UMAP[one][1] } : { name: "この会社" })}のM&Aの歩み**\n${H.style || ""}${bs.length ? `\n${bs.slice(0, 3).map(d => `- ${maYm(d.date)}: ${d.target}${d.price ? `（${d.price}）` : ""}`).join("\n")}` : ""}`,
        html: maDeepHtml({ ...H, style: "" }, 6, one.startsWith("US_")) + more(`#ma=${one}`, "M&A の画面で見る"), src: `会社の発表・${one.startsWith("US_") ? "年次報告書（10-K）" : "有価証券報告書"}・報道（手で読み取り）` }; }
    const own = P.cos.length ? MA_CASES.cases.filter(c => c.buyer_id === P.cos[0] || c.target_id === P.cos[0]) : MA_CASES.cases;
    if (own.length) return { a: `**${P.cos.length ? maName(MA.byId[P.cos[0]] || { name: "" }) + "の" : ""}M&Aの実例**\n${MA_CASES.premium ? `株価への上乗せの相場: ${MA_CASES.premium.text}（大和総研）。` : ""}`, html: maCaseHtml(own.slice(0, 6)) + more("#ma=cases", "実例をすべて見る"), src: "各社の公表資料・報道（手で選んだもの）" };
    return { a: "この会社のM&Aの実例は、まだ集めていません。", html: more("#ma=cases", "ほかの会社の実例を見る"), src: "サイト内の実例集" };
  }
  let cos = P.cos.slice();
  if (cos.length === 1 && base.co && base.co !== cos[0] && /買収|買ったら|合併|統合|傘下/.test(s)) cos = /に買収され|の傘下/.test(s) ? [cos[0], base.co] : [base.co, cos[0]];
  if (cos.length >= 2) {
    // 並びは文中の順。「AがBを」「AとB」は A が買い手。「BをAが」「BがAに買収され」は逆
    let [b, t] = cos;
    if (/に買収され|の傘下に入/.test(s) && P.cos.length >= 2) [b, t] = [t, b];
    else { const m = s.match(/^(.+?)を(.+?)(が|で)(買収|買|子会社化|傘下)/); if (m && !/(が|は)/.test(m[1])) [b, t] = [t, b]; }
    b = MA.byId[b]; t = MA.byId[t];
    if (!b || !t) return { a: "どちらかの会社は、株価か株式数のデータが足りず、買収の試算ができませんでした。", html: more("#ma", "M&A の画面で探す"), src: linkSrc };
    const held = (await maHeld(t.id)).by[b.id] || 0, p = maDefaults(b, t), d = maDeal(b, t, held, p), [ttl, , msg] = maVerdict(d, p), M = v => moneyU(v, b.cur);
    return { a: [`**${maName(b)}が${maName(t)}を買収したら: ${ttl}**`, msg, d.add > 0 ? `- 払う金額: 約${M(d.price)}（${maUnlisted(t) ? "非上場のため、純資産と上場同業のPBRからの推定額" : t.est ? `決算から推定した時価総額に${p.prem}%上乗せ` : p.prem ? `株価に${p.prem}%上乗せ` : "買収手続き中のため、今の株価のまま"}で全株${held >= 0.005 ? `、すでに持つ${pct(held)}を除く` : ""}）` : "",
      d.add > 0 ? `- 元が取れるまで: ${d.payback ? d.payback.toFixed(1) + "年" : "今の利益では取れない"}（${t.fk ? "3年後までの利益予測を入れた計算。" : ""}今の利益での利回り ${pct(d.yld)}）` : "", d.add > 0 && d.epsUp != null ? `- 買い手の1株利益: ${signPct(d.epsUp)}` : "", d.debt > 0 ? `- 新しい借入: 約${M(d.debt)}` : "", d.needSyn > 0 ? `- 見合うために必要な利益の上積み: 年${M(d.needSyn)}` : ""].filter(Boolean).join("\n"),
      html: more(`#ma=${t.id}&by=${b.id}`, "条件を動かして試算する") + note, src: linkSrc, chips: [`${coRef(t)}の買い手候補は？`, `${coRef(b)}の買収先候補は？`] };
  }
  const id = cos[0] || (!scopes.length && base.co) || null;
  if (id) {
    const c = MA.byId[id], buyer = MA_BUYER_Q.test(s), target = !buyer && MA_TARGET_Q.test(s);
    if (!buyer && !target) return null; // 「買収するには？」は ask.js の tMA（買い方）へ
    if (!c) return { a: "この会社は株価か株式数のデータが足りず、候補を出せませんでした。", html: more("#ma", "M&A の画面で探す"), src: linkSrc };
    const mks = P.markets.length ? m => P.markets.includes(m) : m => m === (buyer ? c.market : "jp") || (!buyer && c.market === m);
    const fs = (buyer ? await maBuyers(id, mks) : await maTargets(id, mks)).slice(0, 6), side = buyer ? "b" : "t";
    return { a: fs.length ? `**${maName(c)}${buyer ? "を買いそうな会社" : "が買うとよさそうな会社"}**\n事業の近さ・払えるか・すでにある出資${buyer ? "" : "・相手の買いやすさ"}で並べると、上位は ${fs.slice(0, 3).map(f => maName(f[side])).join("、")} です。` : "条件に合う会社が見つかりませんでした。",
      html: (fs.length ? maCand(fs, side, c) : "") + more(`#ma=${id}`, `${maName(c)}のM&Aを詳しく見る`) + note, src: linkSrc, chips: [buyer ? `${coRef(c)}の買収先候補は？` : `${coRef(c)}の買い手候補は？`, `${coRef(c)}を買収するには？`] };
  }
  // 会社の指定なし: 条件で探す画面へ。業種があれば絞る
  if (/買収(先|候補|し|でき|する)|買える|m&a/.test(s)) {
    const sc = scopes[0], sec = sc && (MA.O.sectors[sc.id] || MA.O.subs[sc.id]) ? sc.id : "all", on = ["noparent", "black"];
    const rows = MA.rows.filter(c => c.market === "jp" && !c.est && (sec === "all" || c.sec === sec || c.sub === sec) && c.ni > 0 && !c.parent && !c.live && c.revY >= 1e10).sort((a, b) => (b.takeover ?? 0) - (a.takeover ?? 0)).slice(0, 8);
    if (!rows.length) return null;
    return { a: `**${sec === "all" ? "日本の上場会社" : MA.O.sectors[sec] || MA.O.subs[sec]}で、買収先を探すなら**\n親会社がいない黒字の会社（売上100億円以上）を、買収されやすさの目安が高い順に並べました。`,
      html: qaTable(rows, [{ h: "会社", l: 1, v: c => `<a href="#ma=${c.id}">${esc(maName(c))}</a>` }, { h: "買収されやすさ", v: c => c.takeover != null ? c.takeover + "点" : "—" }, { h: "買う金額の目安", v: c => maYen(c.cap * (1 + MA_PREM), c.cur) }, { h: "PBR", v: c => c.pbr != null ? c.pbr.toFixed(2) + "倍" : "—" }, { h: "ファンド", v: c => c.fund ? pct(c.fund) : "—" }]) + more(`#ma=find:${on.join(",")}${sec === "all" ? "" : ";" + sec}`, "条件を変えて探す") + note,
      src: linkSrc, chips: rows.slice(0, 2).map(c => `${coRef(c)}の買い手候補は？`) };
  }
  return null;
}
