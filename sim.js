"use strict";
// シナリオで試す（#sim=ID）— 打ち手（利益率の改善・買収・売却・成長・新しい地域）を組み合わせたシナリオを、
// 手元の決算・セグメント・同業のデータでブラウザ内で計算し、結果から「次の一手」を決まったルールで出す。追加料金なし。
// data/sim/<id>.json（Claude がスレッドで書いたシナリオ集）があれば、その問い・前提・シナリオ・読み筋を最初の回に使う。
// 無ければ、どの会社でも同じ手順で最初の4シナリオを自動で作る。
// app.js の $, esc, getJSON, FX, toYen, moneyU, pct, median, short, loadOnto, loadPrices, loadUni を使う。

const SIM = { id: null, rounds: [], ctx: null };
const LEVER_NAME = { margin: "利益率を上げる", acquire: "買収する", divest: "売る・縮める", grow: "伸ばす", enter: "新しく出る" };
const fmtSim = (v, cur) => v == null || !isFinite(v) ? "—" : moneyU(v, cur);
const dlt = (v, cur) => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "−") + moneyU(Math.abs(v), cur);
const epsTxt = (v, ctx) => v == null || !isFinite(v) ? "—" : ctx.cur === "JPY" ? Math.round(v).toLocaleString("ja-JP") + "円" : "$" + v.toFixed(2);
const deBad = (ctx, r) => ctx.deMax != null && r.de != null && r.de > ctx.deMax && r.de > (baseRes(ctx).de ?? 0) + 0.005;
const xTimes = v => v == null || !isFinite(v) ? "—" : v.toFixed(2) + "倍";
const clone = o => JSON.parse(JSON.stringify(o));
const scName = sc => sc.short || sc.title;

// ---------------------------------------------------------------- 出発点（直近の通期）
async function simContext(id) {
  let v = await getJSON(`data/view/${encodeURIComponent(id)}.json`);
  v ||= await getJSON(`data/u/view/${encodeURIComponent(id)}.json`);
  if (!v?.annual?.length) return null;
  const [seg, book, O, P] = await Promise.all([getJSON(`data/u/seg/${encodeURIComponent(id)}.json`), getJSON(`data/sim/${encodeURIComponent(id)}.json`), loadOnto(), loadPrices()]);
  const a = [...v.annual].reverse().find(r => r.revenue != null && (r.operating_income != null || r.pretax_income != null));
  if (!a) return null;
  const cur = v.currency || "USD";
  const opLabel = a.operating_income != null ? "営業利益" : "税引前利益";
  const op = a.operating_income ?? a.pretax_income;
  const pre = a.pretax_income ?? op;
  const tax = pre > 0 && a.net_income != null ? Math.min(0.45, Math.max(0.15, 1 - a.net_income / pre)) : 0.3;
  const eq = a.equity ?? (a.net_income != null && a.roe ? a.net_income / a.roe : null);
  const as = book?.assumptions || {};
  const debt = as.debt ?? (as.de != null && eq ? as.de * eq : null);
  let segs = (seg?.items || []).filter(s => s.sales > 0).map(s => ({ name: s.name, sales: s.sales, profit: s.profit ?? null }));
  if (seg && seg.currency && seg.currency !== cur) segs = []; // 通貨が違うときは使わない
  if (!segs.length) segs = [{ name: "全社", sales: a.revenue, profit: op }];
  const me = O?.byId?.[id];
  const val = valuation(v, P);
  return { id, v, a, cur, opLabel, op, rev: a.revenue, ni: a.net_income, eq, debt, tax, segs, book, O, P, me,
    shares: a.shares || (a.eps ? a.net_income / a.eps : null), price: val?.price ?? null,
    rate: as.rate ?? 0.045, deMax: as.de_target ?? null, peer: book?.peer || (me?.sub ? { sub: me.sub, market: v.market } : { sector: me?.s, market: v.market }),
    segUnit: seg?.period_end ? `${seg.period_end.slice(0, 7)}期` : "" };
}

// 同業（オントロジーの細分類×国）。利益率の中央値と、買収候補の一覧に使う
function simPeers(ctx, peer = ctx.peer) {
  const O = ctx.O; if (!O) return [];
  if (peer.ids) return peer.ids.map(i => O.byId[i]).filter(c => c && c.m != null && c.rev > 0);
  return O.companies.filter(c => c.id !== ctx.id && (!peer.market || c.mk === peer.market) &&
    (peer.sub ? c.sub === peer.sub : peer.sector ? c.s === peer.sector : true) && c.m != null && c.rev > 0)
    .sort((a, b) => (toYen(b.rev, b.cur) ?? 0) - (toYen(a.rev, a.cur) ?? 0)).slice(0, 15);
}
const peerMedian = (ctx, peer) => median(simPeers(ctx, peer).map(c => c.m));

// 買収先の数字（売上・利益率・時価総額）。時価総額が無ければ 純資産×1.5 で置く
const TGT = {};
async function simTarget(id) {
  if (TGT[id]) return TGT[id];
  let v = await getJSON(`data/view/${encodeURIComponent(id)}.json`);
  v ||= await getJSON(`data/u/view/${encodeURIComponent(id)}.json`);
  if (!v?.annual?.length) return null;
  const a = [...v.annual].reverse().find(r => r.revenue != null && (r.pretax_income != null || r.operating_income != null));
  if (!a) return null;
  const P = await loadPrices(), val = valuation(v, P);
  const eq = a.equity ?? (a.net_income && a.roe ? a.net_income / a.roe : null);
  const cap = val?.cap ?? null;
  return TGT[id] = { id, name: v.name, market: v.market, cur: v.currency || "USD", rev: a.revenue,
    margin: (a.operating_income ?? a.pretax_income) / a.revenue, eq, cap, price: cap ?? (eq ? eq * 1.5 : null), priceBasis: cap ? "時価総額" : "純資産×1.5" };
}

// ---------------------------------------------------------------- 計算
// 出発点にシナリオの打ち手を順に当てて、1年分（効果が出そろった年）の姿を出す
async function simRun(ctx, sc) {
  const segs = clone(ctx.segs), notes = [];
  let dProfit = 0, dRev = 0, dDebt = 0, dEq = 0, dShares = 0, invest = 0, dInt = 0;
  const segOf = name => segs.find(s => s.name === name) || segs[0];
  // 利益率の改善は、買収で加わる前の事業に当てる（先に計算する）
  const order = [...sc.levers].sort((x, y) => (x.type === "margin" ? 0 : 1) - (y.type === "margin" ? 0 : 1));
  for (const L of order) {
    const p = L.p || {};
    if (L.type === "margin") {
      const s = segOf(p.seg), to = p.to ?? peerMedian(ctx, p.peer) ?? 0.08, before = s.profit ?? 0;
      const reach = p.reach ?? 1, m0 = before / s.sales, m1 = m0 + (to - m0) * reach;
      s.profit = s.sales * m1; dProfit += s.profit - before;
      notes.push(`${s.name}の利益率 ${pct(m0)}→${pct(m1)}`);
    }
    if (L.type === "acquire") {
      const t = p.target && await simTarget(p.target);
      if (!t || t.price == null) { notes.push("買収先のデータが無いため計算できません"); continue; }
      const k = (FX[t.cur] ?? 1) / (FX[ctx.cur] ?? 1); // 買収先の通貨 → 自社の通貨
      const price = t.price * (1 + (p.premium ?? 0.3)) * k, rev = t.rev * k, prof = rev * (t.margin + (p.synergy ?? 0));
      const debtPart = price * (p.debt ?? 1);
      dRev += rev; dProfit += prof; dDebt += debtPart; invest += price; dInt += debtPart * ctx.rate;
      if (p.debt < 1 && ctx.price) { dEq += price - debtPart; dShares += (price - debtPart) / ctx.price; }
      const s = segOf(p.into); s.sales += rev; s.profit = (s.profit ?? 0) + prof;
      notes.push(`${short(t.name)}を${moneyU(price, ctx.cur)}で買収（${t.priceBasis}に${Math.round((p.premium ?? 0.3) * 100)}%上乗せ、借入${Math.round((p.debt ?? 1) * 100)}%）`);
    }
    if (L.type === "divest") {
      const s = segOf(p.seg), share = p.share ?? 1;
      const sales = p.sales ?? s.sales * share, prof = p.profit ?? (s.profit ?? 0) * share;
      const proceeds = p.proceeds ?? Math.max(0, prof) * (p.multiple ?? 8);
      s.sales -= sales; s.profit = (s.profit ?? 0) - prof;
      dRev -= sales; dProfit -= prof; dDebt -= proceeds; dInt -= proceeds * ctx.rate; invest -= proceeds;
      notes.push(`${s.name}の${p.label || Math.round(share * 100) + "%"}を売却（売上${moneyU(sales, ctx.cur)}、${moneyU(proceeds, ctx.cur)}を借入の返済に）`);
    }
    if (L.type === "grow") {
      const s = segOf(p.seg), f = Math.pow(1 + (p.cagr ?? 0.05), p.years ?? 3) - 1, add = s.sales * f;
      const m = p.margin ?? (s.profit ?? 0) / s.sales, cost = add * (p.capital ?? 0.6);
      s.sales += add; s.profit = (s.profit ?? 0) + add * m;
      dRev += add; dProfit += add * m; dDebt += cost; invest += cost; dInt += cost * ctx.rate;
      notes.push(`${s.name}を年${Math.round((p.cagr ?? 0.05) * 100)}%で${p.years ?? 3}年伸ばす（売上+${moneyU(add, ctx.cur)}、必要資金${moneyU(cost, ctx.cur)}）`);
    }
    if (L.type === "enter") {
      const sales = p.sales ?? ctx.rev * 0.03, m = p.margin ?? 0.05, cost = p.invest ?? sales * 0.8;
      segs.push({ name: p.name || "新しい地域", sales, profit: sales * m, added: true });
      dRev += sales; dProfit += sales * m; dDebt += cost; invest += cost; dInt += cost * ctx.rate;
      notes.push(`${p.name || "新しい地域"}に出る（売上${moneyU(sales, ctx.cur)}、利益率${pct(m)}、投資${moneyU(cost, ctx.cur)}）`);
    }
  }
  const op = ctx.op + dProfit, rev = ctx.rev + dRev;
  const ni = ctx.ni != null ? ctx.ni + (dProfit - dInt) * (1 - ctx.tax) : null;
  const eq = ctx.eq != null ? ctx.eq + dEq : null;
  const debt = ctx.debt != null ? Math.max(0, ctx.debt + dDebt) : null;
  const shares = ctx.shares ? ctx.shares + dShares : null;
  return { sc, segs, notes, rev, op, ni, eq, debt, dDebt, invest, dInt, margin: op / rev, roe: ni != null && eq ? ni / eq : null,
    de: debt != null && eq ? debt / eq : null, eps: ni != null && shares ? ni / shares : null, dNi: ni != null && ctx.ni != null ? ni - ctx.ni : null };
}
const baseRes = ctx => ({ rev: ctx.rev, op: ctx.op, ni: ctx.ni, eq: ctx.eq, debt: ctx.debt, margin: ctx.op / ctx.rev, roe: ctx.ni != null && ctx.eq ? ctx.ni / ctx.eq : null,
  de: ctx.debt != null && ctx.eq ? ctx.debt / ctx.eq : null, eps: ctx.ni != null && ctx.shares ? ctx.ni / ctx.shares : null, dNi: 0, invest: 0 });

// ---------------------------------------------------------------- 最初のシナリオ（シナリオ集が無いとき）
async function autoScenarios(ctx) {
  const tot = ctx.segs.reduce((t, s) => t + s.sales, 0) || ctx.rev;
  const big = [...ctx.segs].filter(s => !/^(その他|全社|調整|消去|other|corporate|eliminations?)/i.test(s.name) && s.sales >= tot * 0.05).sort((a, b) => b.sales - a.sales);
  const mOf = s => s.profit != null ? s.profit / s.sales : null;
  const pm = peerMedian(ctx);
  const weak = big.filter(s => mOf(s) != null).sort((a, b) => mOf(a) - mOf(b))[0] || big[0];
  const strong = big.filter(s => mOf(s) != null).sort((a, b) => mOf(b) - mOf(a))[0] || big[0];
  const out = [];
  if (weak && pm != null && mOf(weak) < pm) out.push({ key: "A", title: `${weak.name}の利益率を同業並みに`, why: `${weak.name}の利益率は${pct(mOf(weak))}で、同業の中央値${pct(pm)}を下回っています。`,
    levers: [{ type: "margin", p: { seg: weak.name, reach: 0.5 } }] });
  // 買収: 同業で、自社の売上の1〜3割くらいの会社
  const cands = simPeers(ctx).filter(c => { const r = toYen(c.rev, c.cur) / toYen(ctx.rev, ctx.cur); return r > 0.05 && r < 0.4; });
  const t = cands.sort((a, b) => b.m - a.m)[0];
  if (t) out.push({ key: "B", title: `${short(t.name)}を買収`, why: `同業で売上が自社の${Math.round(toYen(t.rev, t.cur) / toYen(ctx.rev, ctx.cur) * 100)}%、利益率${pct(t.m)}の会社です。`,
    levers: [{ type: "acquire", p: { target: t.id, premium: 0.3, debt: 1, into: big[0]?.name } }] });
  // 売る候補は、売上の35%未満の事業のうち利益率がいちばん低いもの（主力を半分売る案は出さない）
  const cut = big.filter(s => s.sales < tot * 0.35 && mOf(s) != null).sort((a, b) => mOf(a) - mOf(b))[0];
  if (cut && big.length > 1) out.push({ key: "C", title: `${cut.name}を半分に縮める`, why: `主力以外で利益率がいちばん低い事業（${pct(mOf(cut))}）を減らし、入ったお金で借入を返します。`,
    levers: [{ type: "divest", p: { seg: cut.name, share: 0.5, multiple: 8 } }] });
  if (strong) out.push({ key: "D", title: `${strong.name}を伸ばす`, why: `利益率がいちばん高い事業（${pct(mOf(strong))}）に資金を寄せます。`,
    levers: [{ type: "grow", p: { seg: strong.name, cagr: 0.06, years: 3, capital: 0.6 } }] });
  return out;
}

// ---------------------------------------------------------------- 次の一手（決まったルール）
async function nextMoves(ctx, results) {
  const b = baseRes(ctx), ideas = [], used = new Set();
  const gain = r => r.dNi ?? (r.op - ctx.op);
  const ok = results.filter(r => isFinite(gain(r)));
  if (!ok.length) return ideas;
  const best = [...ok].sort((x, y) => gain(y) - gain(x))[0];
  // 1) 財務の目標を超え、出発点より悪くなるシナリオ → 売却を組み合わせて D/E を戻す
  //    同じ回に「売る」だけのシナリオがあればそれと組み合わせ、無ければ売る候補の事業（シナリオ集の divest_pool か、利益率の低い事業）を必要なだけ売る
  const over = r => ctx.deMax != null && r.de != null && r.de > ctx.deMax && b.de != null && r.de > b.de + 0.005;
  const sellOnly = ok.filter(r => r.sc.levers.length && r.sc.levers.every(l => l.type === "divest"));
  for (const r of ok) {
    if (!over(r) || used.has(r.sc.key) || r.sc.levers.some(l => l.type === "divest")) continue;
    const need = r.debt - Math.max(ctx.deMax, b.de) * r.eq; // 出発点の D/E（か目標）に戻すのに返す借入
    const pair = sellOnly.find(x => !x.sc.key.includes(r.sc.key));
    if (pair) {
      ideas.push({ why: `「${r.sc.title}」は D/E が${xTimes(r.de)}に上がります。「${pair.sc.title}」で入るお金（${fmtSim(-pair.invest, ctx.cur)}）を返済に回すと、どこまで戻るかを見ます（戻すのに要る返済は約${fmtSim(need, ctx.cur)}）。`,
        sc: { key: `${r.sc.key}×${pair.sc.key}`, title: `${scName(r.sc)} ＋ ${scName(pair.sc)}`, levers: [...clone(r.sc.levers), ...clone(pair.sc.levers)] } });
    } else {
      const pool = ctx.book?.divest_pool;
      const s = r.segs.filter(x => x.profit > 0 && x.sales > 0 && (pool ? pool.includes(x.name) : !r.sc.levers.some(l => l.p?.into === x.name || l.p?.seg === x.name)))
        .sort((x, y) => x.profit / x.sales - y.profit / y.sales)[0];
      if (s) {
        const mult = 8, share = Math.min(1, need / (s.profit * mult));
        ideas.push({ why: `「${r.sc.title}」は D/E が${xTimes(r.de)}に上がります。${s.name}の${Math.round(share * 100)}%を利益の${mult}倍で売れば出発点の水準に戻る計算です。`,
          sc: { key: r.sc.key + "+売却", title: `${scName(r.sc)} ＋ ${s.name}の一部売却`, levers: [...clone(r.sc.levers), { type: "divest", p: { seg: s.name, share: +share.toFixed(2), multiple: mult } }] } });
      }
    }
    if (r.sc.levers.some(l => l.type === "acquire" && (l.p.debt ?? 1) > 0.5)) ideas.push({ why: `借入だけで買わず、代金の半分を新しい株で払う形です。D/E は上がりにくくなる代わりに、1株あたり利益が薄まります。`,
      sc: { key: r.sc.key + "+株式", title: `${scName(r.sc)}（半分を株式で）`, levers: clone(r.sc.levers).map(l => l.type === "acquire" ? { ...l, p: { ...l.p, debt: 0.5 } } : l) } });
    used.add(r.sc.key);
  }
  // 2) 効き目の大きい2つを組み合わせる（同じ事業を逆向きにいじらないもの）
  const top = [...ok].filter(r => gain(r) > 0).sort((x, y) => gain(y) - gain(x)).slice(0, 2);
  if (top.length === 2 && !top[0].sc.key.includes("×") && !top[1].sc.key.includes("×")) {
    const segsA = new Set(top[0].sc.levers.map(l => l.p?.seg).filter(Boolean));
    const clash = top[1].sc.levers.some(l => l.type === "divest" && segsA.has(l.p?.seg)) || top[0].sc.levers.some(l => l.type === "divest" && top[1].sc.levers.some(m => m.p?.seg === l.p?.seg));
    if (!clash) ideas.push({ why: `効き目が大きいのは「${top[0].sc.title}」（純利益${dlt(gain(top[0]), ctx.cur)}）と「${top[1].sc.title}」（${dlt(gain(top[1]), ctx.cur)}）。両方やると足し算になるか、財務がもつかを見ます。`,
      sc: { key: `${top[0].sc.key}×${top[1].sc.key}`, title: `${scName(top[0].sc)} ＋ ${scName(top[1].sc)}`, levers: [...clone(top[0].sc.levers), ...clone(top[1].sc.levers)] } });
  }
  // 2b) お金を使わずに利益を増やす案 ＋ 売って借入を返す案（成長と財務の両立）
  const free = [...ok].filter(r => r.invest <= 0 && gain(r) > 0 && !r.sc.levers.some(l => l.type === "divest")).sort((x, y) => gain(y) - gain(x))[0];
  const sell = sellOnly[0];
  if (free && sell && !ideas.some(i => i.sc.key.includes(free.sc.key) && i.sc.key.includes(sell.sc.key)))
    ideas.push({ why: `「${free.sc.title}」は新しいお金なしで純利益${dlt(gain(free), ctx.cur)}、「${sell.sc.title}」は借入を返して D/E を${xTimes(sell.de)}にします。組み合わせて、成長と財務を両立できるかを見ます。`,
      sc: { key: `${free.sc.key}×${sell.sc.key}`, title: `${scName(free.sc)} ＋ ${scName(sell.sc)}`, levers: [...clone(free.sc.levers), ...clone(sell.sc.levers)] } });
  // 3) 投資の効率: 投じたお金あたりの純利益の増え方がいちばん良いもの・悪いもの
  const inv = ok.filter(r => r.invest > 0 && r.dNi != null);
  if (inv.length) {
    const eff = r => r.dNi / r.invest;
    const lo = [...inv].sort((x, y) => eff(x) - eff(y))[0];
    if (eff(lo) < ctx.rate * (1 - ctx.tax) * 2) {
      const acq = lo.sc.levers.find(l => l.type === "acquire");
      if (acq) {
        // 同じ同業から、利益率が高い別の候補
        const t0 = await simTarget(acq.p.target);
        const alt = simPeers(ctx, acq.p.peer || ctx.peer).filter(c => c.id !== acq.p.target && c.m > (t0?.margin ?? 0) && toYen(c.rev, c.cur) < toYen(t0?.rev ?? 0, t0?.cur) * 2.5).sort((a, b) => b.m - a.m)[0];
        if (alt) ideas.push({ why: `「${lo.sc.title}」は投じたお金に対して純利益の増え方が年${pct(eff(lo))}と低めです。利益率の高い${short(alt.name)}（${pct(alt.m)}）ならどうなるかを比べます。`,
          sc: { key: lo.sc.key + "'", title: `${short(alt.name)}を買収`, levers: clone(lo.sc.levers).map(l => l === acq || l.type === "acquire" ? { ...l, p: { ...l.p, target: alt.id } } : l) } });
      }
    }
  }
  // 4) 弱気の場合: いちばん良いシナリオが半分しか実現しなかったら
  if (best && gain(best) > 0 && !best.sc.key.endsWith("弱気")) {
    const half = clone(best.sc.levers).map(l => l.type === "margin" ? { ...l, p: { ...l.p, reach: (l.p.reach ?? 1) / 2 } } :
      l.type === "acquire" ? { ...l, p: { ...l.p, premium: (l.p.premium ?? 0.3) + 0.2, synergy: -0.02 } } :
      l.type === "grow" ? { ...l, p: { ...l.p, cagr: (l.p.cagr ?? 0.05) / 2 } } :
      l.type === "enter" ? { ...l, p: { ...l.p, margin: (l.p.margin ?? 0.05) / 2 } } : l);
    ideas.push({ why: `いちばん効く「${best.sc.title}」が思ったほど進まなかったとき（改善は半分、買収は高値づかみ、成長は半分）に、まだ出発点より良いかを確かめます。`,
      sc: { key: best.sc.key + "弱気", title: `${scName(best.sc)}（弱気の場合）`, levers: half } });
  }
  // 5) どれも ROE を上げないなら、ROE を下げている事業を減らす
  if (b.roe != null && ok.every(r => r.roe == null || r.roe <= b.roe)) {
    const s = ctx.segs.filter(x => x.profit != null).sort((x, y) => x.profit / x.sales - y.profit / y.sales)[0];
    if (s) ideas.push({ why: `どのシナリオも ROE が出発点（${pct(b.roe)}）を超えません。利益率の低い${s.name}を3割減らす案を見ます。`,
      sc: { key: "縮小", title: `${s.name}を3割縮める`, levers: [{ type: "divest", p: { seg: s.name, share: 0.3, multiple: 8 } }] } });
  }
  const seen = new Set(SIM.rounds.flatMap(r => r.scenarios.map(s => s.key)));
  return ideas.filter(i => !seen.has(i.sc.key)).slice(0, 5);
}

// 回ごとのまとめの一文（数字から決まった言い回しで）
function roundTake(ctx, res) {
  const g = r => r.dNi ?? (r.op - ctx.op);
  const s = [...res].sort((x, y) => g(y) - g(x));
  if (!s.length) return "";
  const best = s[0], worst = s[s.length - 1];
  const b0 = baseRes(ctx), fin = ctx.deMax != null ? res.filter(r => r.de != null && r.de > ctx.deMax && r.de > (b0.de ?? 0) + 0.005) : [];
  const eff = res.filter(r => r.invest > 0 && r.dNi != null).sort((x, y) => y.dNi / y.invest - x.dNi / x.invest)[0];
  return [`純利益がいちばん増えるのは「${best.sc.title}」（${dlt(g(best), ctx.cur)}）${worst !== best ? `、いちばん小さいのは「${worst.sc.title}」（${dlt(g(worst), ctx.cur)}）` : ""}。`,
    ctx.deMax != null && b0.de > ctx.deMax ? `出発点の D/E（${xTimes(b0.de)}）はすでに目標（${xTimes(ctx.deMax)}）より高い状態です。` : "",
    fin.length ? `D/E をさらに押し上げるのは ${fin.map(r => `「${r.sc.title}」`).join("")}。` : "",
    ctx.debt == null ? "有利子負債が分からないため D/E は出していません。上の前提に入れると、財務の制約も次の一手に入ります。" : "",
    ctx.deMax != null ? (res.filter(r => r.de != null && r.de <= ctx.deMax).map(r => `「${r.sc.title}」`).join("") || "目標の D/E まで下がるシナリオはまだありません") + (res.some(r => r.de != null && r.de <= ctx.deMax) ? "は目標の D/E の内に収まります。" : "。") : "",
    eff ? `投じたお金あたりの効き目が最も良いのは「${eff.sc.title}」（年${pct(eff.dNi / eff.invest)}）。` : "",
    res.some(r => r.invest <= 0 && g(r) > 0) ? `新しいお金を使わずに利益が増えるのは ${res.filter(r => r.invest <= 0 && g(r) > 0).map(r => `「${r.sc.title}」`).join("")}。` : ""].join("");
}

// ---------------------------------------------------------------- 画面
async function renderSim(id, q) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const ctx = await simContext(id);
  if (!ctx) { $("#app").innerHTML = `<p>この会社のデータが足りないため、シナリオを計算できません。 <a href="#co=${esc(id)}">会社のページへ</a></p>`; return; }
  document.title = `${ctx.v.name}のシナリオ | サクッと企業未来予測`;
  const saved = store.get("sim:" + id, null);
  if (SIM.id !== id) {
    SIM.id = id; SIM.ctx = ctx;
    SIM.rounds = saved?.rounds?.length ? saved.rounds : [{ title: "1回目", scenarios: ctx.book?.scenarios?.length ? clone(ctx.book.scenarios) : await autoScenarios(ctx), take: ctx.book?.round_take }];
  }
  SIM.ctx = ctx;
  const bk = ctx.book;
  const question = q || bk?.question || `${ctx.v.name}をもっと伸ばすには？`;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ <a href="#co=${esc(id)}">${esc(ctx.v.name)}</a> /</span><span>シナリオで試す</span></nav>
    <section class="sim-hero">
      <h1>${esc(question)}</h1>
      <p class="lead">${esc(bk?.lead || `打ち手を組み合わせたシナリオを、${ctx.v.name}の直近の決算（${ym(ctx.a.end)}期）と事業ごとの数字、同業の利益率で計算します。結果を見て「次の一手」を足し、回を重ねて考えます。`)}</p>
      <div class="sim-base">${[["売上", fmtSim(ctx.rev, ctx.cur)], [ctx.opLabel, fmtSim(ctx.op, ctx.cur)], ["利益率", pct(ctx.op / ctx.rev)], ["純利益", fmtSim(ctx.ni, ctx.cur)],
        ["ROE", pct(baseRes(ctx).roe)], ["D/E", ctx.debt != null ? xTimes(baseRes(ctx).de) : "—"]].map(([l, x]) => `<div><span>${l}</span><b>${x}</b></div>`).join("")}</div>
      ${bk?.context?.length ? `<ul class="sim-ctx">${bk.context.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
    </section>
    <section class="panel sim-assume"><h2 class="h-sm">前提</h2>
      <div class="sim-row">
        <label>有利子負債<input type="number" step="any" data-a="debt" value="${ctx.debt != null ? Math.round(ctx.debt / scale(ctx.cur)) : ""}" placeholder="不明"><small>${unitName(ctx.cur)}</small></label>
        <label>財務の目標 D/E<input type="number" step="0.01" data-a="deMax" value="${ctx.deMax ?? ""}" placeholder="なし"><small>倍以下</small></label>
        <label>借入の金利<input type="number" step="0.1" data-a="rate" value="${(ctx.rate * 100).toFixed(1)}"><small>%</small></label>
        <label>税率<input type="number" step="1" data-a="tax" value="${Math.round(ctx.tax * 100)}"><small>%（決算から）</small></label>
      </div>
      <p class="note">${esc(bk?.assumptions?.note || "有利子負債は決算データに無いため、分かれば入れてください（D/E の計算に使います）。")} 買収・成長・新しい地域に要るお金は借入、売却で入ったお金は借入の返済に当てる前提です。為替は1ドル${FX.USD}円の目安。</p>
    </section>
    <div id="sim-rounds"></div>
    <section class="panel"><h2 class="h-sm">自分でシナリオを足す</h2><div id="sim-add"></div></section>
    <p class="note">ここの計算は、直近1年の数字に打ち手の効果をそのまま足した概算です。景気・金利・為替の変化、買収にかかる費用や一時的な損益、のれんの償却は入れていません。投資判断の助言ではありません。${bk ? ` シナリオ集は ${esc(bk.made || "")} に Claude が開示資料と決算データを読んで書きました。` : " 最初のシナリオは、事業ごとの利益率と同業の数字から決まった手順で自動で作っています。"}</p>`;
  $$("[data-a]").forEach(el => el.onchange = () => {
    const k = el.dataset.a, x = el.value === "" ? null : +el.value;
    if (k === "debt") ctx.debt = x == null ? null : x * scale(ctx.cur);
    if (k === "deMax") ctx.deMax = x;
    if (k === "rate") ctx.rate = (x ?? 4.5) / 100;
    if (k === "tax") ctx.tax = (x ?? 30) / 100;
    renderSim(id, q);
  });
  await drawRounds(ctx);
  drawAdd(ctx);
  window.scrollTo(0, 0);
}

function simSave() { store.set("sim:" + SIM.id, { rounds: SIM.rounds }); }

async function drawRounds(ctx) {
  const box = $("#sim-rounds"); box.innerHTML = "";
  const b = baseRes(ctx);
  for (const [ri, rd] of SIM.rounds.entries()) {
    const res = await Promise.all(rd.scenarios.map(sc => simRun(ctx, sc)));
    const last = ri === SIM.rounds.length - 1;
    const ideas = last ? await nextMoves(ctx, res) : [];
    const gmax = Math.max(1, ...res.map(r => Math.abs(r.dNi ?? r.op - ctx.op)));
    const sec = document.createElement("section");
    sec.className = "panel sim-round";
    const take = rd.take || roundTake(ctx, res);
    sec.innerHTML = `
      <div class="panel-head"><h2>${esc(rd.title)}${rd.from ? `<span class="muted small">　${esc(rd.from)}</span>` : ""}</h2>
        ${ri > 0 && last ? `<button type="button" class="btn-soft small" data-undo>この回を消す</button>` : ""}</div>
      <div class="sim-cards">${res.map((r, si) => simCard(ctx, r, ri, si, gmax)).join("")}</div>
      <div class="tbl-wrap"><table class="sim-tbl"><thead><tr><th class="l">シナリオ</th><th>売上</th><th>${ctx.opLabel}</th><th>利益率</th><th>純利益</th><th>ROE</th><th>D/E</th><th>1株利益</th><th>投じるお金</th></tr></thead>
        <tbody><tr class="base"><td class="l">出発点</td><td>${fmtSim(b.rev, ctx.cur)}</td><td>${fmtSim(b.op, ctx.cur)}</td><td>${pct(b.margin)}</td><td>${fmtSim(b.ni, ctx.cur)}</td><td>${pct(b.roe)}</td><td>${xTimes(b.de)}</td><td>${epsTxt(b.eps, ctx)}</td><td>—</td></tr>
        ${res.map(r => `<tr><td class="l">${esc(r.sc.title)}</td><td>${fmtSim(r.rev, ctx.cur)}</td><td>${fmtSim(r.op, ctx.cur)}</td><td>${pct(r.margin)}</td><td>${fmtSim(r.ni, ctx.cur)}</td>
          <td class="${cls((r.roe ?? 0) - (b.roe ?? 0))}">${pct(r.roe)}</td><td class="${deBad(ctx, r) ? "neg" : r.de != null && baseRes(ctx).de != null && r.de < baseRes(ctx).de - 0.005 ? "pos" : ""}">${xTimes(r.de)}</td><td class="${cls((r.eps ?? 0) - (b.eps ?? 0))}">${epsTxt(r.eps, ctx)}</td><td>${r.invest > 0 ? fmtSim(r.invest, ctx.cur) : r.invest < 0 ? "回収 " + fmtSim(-r.invest, ctx.cur) : "なし"}</td></tr>`).join("")}</tbody></table></div>
      <div class="sim-take"><b>この回で分かったこと</b><p>${esc(take)}</p>${rd.reads?.length ? `<ul>${rd.reads.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}</div>
      ${last && ideas.length ? `<div class="sim-next"><b>次の一手（結果から自動で出した案）</b>
        <ul>${ideas.map((d, i) => `<li><label><input type="checkbox" data-idea="${i}" checked> <span><b>${esc(d.sc.title)}</b><em>${esc(d.why)}</em></span></label></li>`).join("")}</ul>
        <button type="button" class="btn-soft" data-go>選んだ案で次の回を計算する →</button></div>` : ""}
      ${last && SIM.rounds.length === 1 && ctx.book?.insights?.length ? "" : ""}`;
    box.appendChild(sec);
    $$("[data-edit]", sec).forEach(el => el.onchange = () => {
      const [si, li, k] = el.dataset.edit.split(":"); const L = rd.scenarios[+si].levers[+li];
      const pctKeys = ["to", "reach", "premium", "debt", "share", "cagr", "margin", "synergy", "capital"];
      let x = el.type === "number" ? (el.value === "" ? null : +el.value) : el.value;
      if (x != null && pctKeys.includes(k)) x = x / 100;
      if (x != null && ["sales", "profit", "proceeds", "invest"].includes(k)) x = x * scale(ctx.cur);
      L.p[k] = x; rd.take = null; simSave(); drawRounds(ctx);
    });
    $$("[data-del]", sec).forEach(el => el.onclick = () => { rd.scenarios.splice(+el.dataset.del, 1); rd.take = null; simSave(); drawRounds(ctx); });
    const go = $("[data-go]", sec);
    if (go) go.onclick = () => {
      const pick = $$("[data-idea]", sec).filter(x => x.checked).map(x => ideas[+x.dataset.idea]);
      if (!pick.length) return;
      SIM.rounds.push({ title: `${SIM.rounds.length + 1}回目`, from: "前の回の結果から", scenarios: pick.map(d => ({ ...clone(d.sc), why: d.why })) });
      simSave(); drawRounds(ctx).then(() => box.lastElementChild.scrollIntoView({ behavior: "smooth" }));
    };
    const undo = $("[data-undo]", sec);
    if (undo) undo.onclick = () => { SIM.rounds.pop(); simSave(); drawRounds(ctx); };
  }
  // シナリオ集の示唆（最後に）
  if (ctx.book?.insights?.length) {
    const s = document.createElement("section"); s.className = "panel sim-insight";
    s.innerHTML = `<h2>示唆</h2><ul class="points">${ctx.book.insights.map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail)}</span></li>`).join("")}</ul>
      <p class="note">Claude がシナリオ集を書いたときの読みです。上で前提を変えると数字は変わりますが、この文は変わりません。</p>
      <p><button type="button" class="btn-soft" data-reset>最初のシナリオに戻す</button></p>`;
    box.appendChild(s);
    $("[data-reset]", s).onclick = () => { store.set("sim:" + SIM.id, null); SIM.id = null; renderSim(ctx.id); };
  } else {
    const s = document.createElement("p"); s.innerHTML = `<button type="button" class="btn-soft" data-reset>最初のシナリオに戻す</button>`; box.appendChild(s);
    $("[data-reset]", s).onclick = () => { store.set("sim:" + SIM.id, null); SIM.id = null; renderSim(ctx.id); };
  }
}

// 1つのシナリオのカード: 打ち手（数字を変えられる）と、純利益の増減の棒
function simCard(ctx, r, ri, si, gmax) {
  const g = r.dNi ?? r.op - ctx.op, w = Math.abs(g) / gmax * 50;
  const segNames = ctx.segs.map(s => s.name);
  const inp = (li, k, v, opt = {}) => `<input type="number" step="${opt.step ?? 1}" data-edit="${si}:${li}:${k}" value="${v == null ? "" : opt.money ? Math.round(v / scale(ctx.cur)) : opt.pct ? +(v * 100).toFixed(1) : v}" placeholder="${opt.ph ?? ""}">`;
  const segSel = (li, k, v) => `<select data-edit="${si}:${li}:${k}">${segNames.map(n => `<option${n === v ? " selected" : ""}>${esc(n)}</option>`).join("")}</select>`;
  const lev = (L, li) => {
    const p = L.p;
    if (L.type === "margin") return `${segSel(li, "seg", p.seg)}の利益率を ${inp(li, "to", p.to, { pct: true, step: 0.5, ph: "同業" })}% に、その ${inp(li, "reach", p.reach ?? 1, { pct: true, step: 10 })}% まで近づける`;
    if (L.type === "acquire") return `<span class="sim-tgt" data-tgt="${esc(p.target)}">${esc(TGT[p.target]?.name || p.target)}</span> を上乗せ ${inp(li, "premium", p.premium ?? 0.3, { pct: true, step: 5 })}%、借入 ${inp(li, "debt", p.debt ?? 1, { pct: true, step: 10 })}% で買い、${segSel(li, "into", p.into)}に入れる。利益率の上乗せ ${inp(li, "synergy", p.synergy ?? 0, { pct: true, step: 0.5 })}%`;
    if (L.type === "divest") return `${segSel(li, "seg", p.seg)}の ${p.sales != null ? `売上 ${inp(li, "sales", p.sales, { money: true })} ・利益 ${inp(li, "profit", p.profit, { money: true })}（${esc(p.label || "一部")}）` : `${inp(li, "share", p.share ?? 1, { pct: true, step: 10 })}%`} を売る。売却額 ${inp(li, "proceeds", p.proceeds, { money: true, ph: "利益×" + (p.multiple ?? 8) })}${unitName(ctx.cur)}`;
    if (L.type === "grow") return `${segSel(li, "seg", p.seg)}を 年 ${inp(li, "cagr", p.cagr ?? 0.05, { pct: true, step: 1 })}% で ${inp(li, "years", p.years ?? 3)}年 伸ばす。増えた売上の ${inp(li, "capital", p.capital ?? 0.6, { pct: true, step: 10 })}% の資金が要る`;
    if (L.type === "enter") return `${esc(p.name || "新しい地域")}に出る: 売上 ${inp(li, "sales", p.sales, { money: true })}・利益率 ${inp(li, "margin", p.margin ?? 0.05, { pct: true, step: 0.5 })}%・投資 ${inp(li, "invest", p.invest, { money: true })}${unitName(ctx.cur)}`;
    return "";
  };
  return `<article class="sim-card">
    <header><b>${esc(r.sc.title)}</b><button type="button" class="sim-x" data-del="${si}" aria-label="このシナリオを消す">×</button></header>
    ${r.sc.why ? `<p class="small muted">${esc(r.sc.why)}</p>` : ""}
    <ol class="sim-levers">${r.sc.levers.map((L, li) => `<li><span class="sim-lt">${LEVER_NAME[L.type] || L.type}</span><span>${lev(L, li)}</span></li>`).join("")}</ol>
    <div class="sim-bar"><span class="${g >= 0 ? "pos" : "neg"}" style="${g >= 0 ? `left:50%;width:${w}%` : `left:${50 - w}%;width:${w}%`}"></span></div>
    <p class="sim-res"><span>純利益 <b class="${cls(g)}">${dlt(g, ctx.cur)}</b></span><span>ROE <b>${pct(r.roe)}</b></span><span>D/E <b class="${deBad(ctx, r) ? "neg" : ""}">${xTimes(r.de)}</b></span></p>
    ${r.notes.length ? `<p class="note">${r.notes.map(esc).join("。")}。</p>` : ""}
    ${r.sc.read ? `<p class="sim-read">${esc(r.sc.read)}</p>` : ""}
  </article>`;
}

// 自分でシナリオを足す: 打ち手の種類を選び、最後の回に加える
function drawAdd(ctx) {
  const el = $("#sim-add");
  const peers = simPeers(ctx);
  const segs = ctx.segs.map(s => s.name);
  el.innerHTML = `<div class="sim-row">
    <label>打ち手<select id="sa-type">${Object.entries(LEVER_NAME).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
    <label>事業<select id="sa-seg">${segs.map(n => `<option>${esc(n)}</option>`).join("")}</select></label>
    <label>買収先<select id="sa-tgt">${peers.map(c => `<option value="${c.id}">${esc(short(c.name))}（${c.mk === "jp" ? "日本" : "米国"}・利益率${pct(c.m)}）</option>`).join("")}</select></label>
    <label>名前<input id="sa-name" placeholder="例: 欧州の戸建て"></label>
    <button type="button" class="btn-soft" id="sa-go">最後の回に足す</button></div>
    <p class="note">足したあと、カードの中の数字を変えると計算し直します。買収先は同じ細分類の${ctx.peer?.market ? (ctx.peer.market === "jp" ? "日本" : "米国") : ""}の会社（売上順15社）。別の国の同業を候補にしたいときはシナリオ集に書きます。</p>`;
  $("#sa-go").onclick = () => {
    const t = $("#sa-type").value, seg = $("#sa-seg").value, name = $("#sa-name").value.trim();
    const L = { type: t, p: t === "margin" ? { seg, reach: 1 } : t === "acquire" ? { target: $("#sa-tgt").value, premium: 0.3, debt: 1, into: seg } :
      t === "divest" ? { seg, share: 0.5, multiple: 8 } : t === "grow" ? { seg, cagr: 0.05, years: 3, capital: 0.6 } : { name: name || "新しい地域", sales: ctx.rev * 0.03, margin: 0.05, invest: ctx.rev * 0.03 * 0.8 } };
    const rd = SIM.rounds[SIM.rounds.length - 1];
    const title = name || (t === "acquire" ? `${short(peers.find(c => c.id === L.p.target)?.name || "")}を買収` : `${seg}を${LEVER_NAME[t].replace("する", "")}`);
    rd.scenarios.push({ key: "U" + Date.now().toString(36), title, levers: [L] }); rd.take = null;
    simSave(); drawRounds(ctx);
  };
}
