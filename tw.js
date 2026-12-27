"use strict";
// 台湾の上場企業 — data/u/tw.json（scripts/taiwan.py、取引所の公開データ）を読む。ID は TW_＋証券コード。
// 公開データは「いちばん新しい四半期までの累計」だけで過去の年が無いので、日米とは別の軽い会社ページ・業種一覧にして、
// 日米の順位・中央値・つながり・未来予測には混ぜない。M&A（ma.js・homema.js）には、日米の会社と同じ形の行（twMaRow）で加わる。

let TW = null;
const isTw = id => /^TW_/.test(id);
// 米国にも上場している会社。決算の推移・未来予測は米国側のページにある
const TW_ADR = { US_TSM: "TW_2330", US_UMC: "TW_2303", US_ASX: "TW_3711", US_CHT: "TW_2412" };
const twAdr = id => Object.keys(TW_ADR).find(k => TW_ADR[k] === id);
// 2文字の社名は日本語のふつうの言葉と重なりやすい（友達・統一・大成）ので、質問に「台湾」が無いときはこの会社だけ読む
const TW_SHORT = new Set(["鴻海", "聯電", "華碩", "宏碁", "廣達", "緯創", "和碩", "仁寶"]);

// 旧字体の社名を、日本の字でも探せるように（聯發科→聯発科）
const TW_JI = { 發: "発", 臺: "台", 灣: "湾", 國: "国", 鐵: "鉄", 廣: "広", 寶: "宝", 亞: "亜", 豐: "豊", 榮: "栄", 學: "学", 圓: "円", 德: "徳", 濟: "済", 龍: "竜", 藝: "芸", 醫: "医", 藥: "薬", 證: "証", 萬: "万", 寬: "寛", 氣: "気", 區: "区", 觀: "観", 經: "経", 聲: "声", 關: "関", 櫻: "桜", 澤: "沢", 營: "営", 團: "団" };
const twJi = s => [...s].map(x => TW_JI[x] || x).join("");
// せまい欄用の円（14.9兆円・8,154億円）
const twYen = v => { const y = toYen(v, "TWD"); return y == null ? "—" : Math.abs(y) >= 1e12 ? (y / 1e12).toFixed(1) + "兆円" : bigYen(y); };

async function loadTw() {
  if (TW) return TW;
  const d = await getJSON("data/u/tw.json");
  const rows = (d?.companies || []).map(r => {
    const g = Object.fromEntries(d.fields.map((f, i) => [f, r[i]])), M = x => x == null ? null : x * 1e6;
    const alt = g.ja?.[0] || (g.en && g.en !== g.name ? g.en : ""), m = g.rev > 0 && g.pt != null ? g.pt / g.rev : null;
    return { id: "TW_" + g.code, code: g.code, zh: g.name, name: alt ? `${g.name}（${alt}）` : g.name, full: g.full, en: g.en || "", ja: [...(g.ja || []), ...(twJi(g.name) !== g.name ? [twJi(g.name)] : [])], market: "tw", currency: "TWD", cur: "TWD", sector: g.sec, biz: g.biz || [], board: g.mk,
      price: g.price, cap: M(g.cap), per: g.per, pbr: g.pbr, yield: g.yield == null ? null : g.yield / 100, revenue: M(g.rev), op: M(g.op), pt: M(g.pt), ni: M(g.ni), equity: M(g.eq), assets: M(g.ta),
      yoy: g.yoy, ytd: g.ytd.map(M), url: g.url ? (/^https?:/.test(g.url) ? g.url : "https://" + g.url) : null, since: g.since, big: g.big || [],
      m: m != null && Math.abs(m) <= 1 ? m : null, roe: g.eq > 0 && g.ni != null ? g.ni / g.eq : null, eqr: g.ta > 0 ? g.eq / g.ta : null };
  });
  const [y, q] = (d?.quarter || "0Q0").split("Q").map(Number);
  return TW = { rows, byId: Object.fromEntries(rows.map(c => [c.id, c])), d: d || {}, year: y, span: q ? `${y}年1〜${q * 3}月` : "", ttm: d?.basis === "ttm", mon: +(d?.month || "0-0").slice(5) };
}
const twBasis = () => TW.ttm ? "売上と利益は直近12か月" : `売上と利益は${TW.span}の累計を1年分に引き伸ばした目安（黒字の会社の純利益は、取引所のPERから戻した直近12か月）`;

// M&A の1行。現金・営業キャッシュフロー・株主の持ち分は公開データに無い
function twMaRow(c) {
  const k = FX.TWD, biz = c.biz.filter(b => !MA_BIZ_SKIP.has(b));
  return { id: c.id, name: c.name, sec: c.sector, cur: "TWD", currency: "TWD", market: "tw", code: c.code, fy: TW.d.quarter, rev: c.revenue, op: c.op ?? c.pt, ni: c.ni, eq: c.equity, cash: null, ocf: null, cap: c.cap, price: c.price, m: c.m, g: c.yoy,
    payout: c.per > 0 && c.yield != null ? c.per * c.yield : null, revY: c.revenue == null ? null : c.revenue * k, capY: c.cap * k, eqY: c.equity * k, fin: MA_FIN.has(c.sector), pbr: c.pbr, per: c.per, cashR: null, shares: c.cap / c.price,
    biz, main: biz, live: null, ja: [c.zh, ...c.ja, c.en, c.full].filter(Boolean), fk: null };
}
// 台湾の会社を買う方法（ma.js の maPlanOf と会社ページから）。c は loadTw の行か twMaRow
function maPlanTw(c) {
  const all = c.cap != null ? `全株なら約 ${maYen(c.cap * (1 + MA_PREM), "TWD").replace(/^約/, "")}（3割上乗せの目安）` : "", M = [], capY = c.cap != null ? toYen(c.cap, "TWD") : 0;
  const add = (key, fit, name, how, why, care) => M.push({ key, fit, name, how, why: why.filter(Boolean), care }), big = TW?.byId[c.id]?.big || [];
  add("tob", 3, "公開買付け（公開収購）で買い集める", "期間と値段を決めて、すべての株主から株を買い取ります。50日以内に発行済み株式の20%以上を取得しようとするときは、公開買付けにするのが決まりです。", [all], "相手の取締役会が賛成するかどうかで、集まり方が大きく変わります。");
  add("stock", capY >= 3e11 ? 2 : 1, "株式交換・合併で100%を取り込む", "相手の株主総会で承認を得て、現金か自社の株を渡して完全子会社にします。", ["反対する株主の分も含めて全株が手に入る"], "日本の会社が自社の株を渡す形は、台湾の当局の許可や株の扱いが複雑になるため、現金のほうが現実的です。");
  if (big.length) add("block", 2, "大株主と話をつけてから始める", `10%を超えて持つ株主として ${big.slice(0, 3).join("、")} が届け出ています。`, ["まとまった株を持つ相手と先に合意できれば、成立の見通しが立ちやすい"], "50日以内に20%以上を取得する場合は、相対の取引ではなく公開買付けが必要です。");
  add("step", 2, "資本業務提携から始めて、段階的に買い増す", "新しい株の引き受けなどで一部を持ち、共同事業の実績を作ります。", ["創業家や経営陣の賛成を得やすい"], "5%を超えて持つと、大量保有の届出が必要です。");
  return { methods: M.sort((a, b) => b.fit - a.fit), cap: c.cap, capY, caution: "海外の会社が台湾の上場会社の株を10%以上取得するときは、経済部の投資審議司の許可が前もって必要です。半導体など、国の安全にかかわる技術を持つ会社は審査が厳しくなります。" };
}

// ================================================================ 会社ページ（#co=TW_2317）
const twCell = v => moneyCell(v, "TWD", "JPY");
const twSrc = () => `<p class="note">出典: 台湾証券取引所（TWSE）と証券櫃檯買賣中心（TPEx）の公開データを加工して作成。決算は${TW.year}年第${TW.d.quarter.slice(-1)}四半期まで、株価は${TW.d.price_date}の終値。${twBasis()}です。円は1台湾ドル${FX.TWD}円の目安で換算しています。業種は台湾の産業分類を日本の33業種に置きかえたもので、ずれることがあります。</p>`;
const twPeers = c => { const L = TW.rows.filter(x => x.sector === c.sector && x.revenue != null).sort((a, b) => b.revenue - a.revenue), i = L.findIndex(x => x.id === c.id); return { L, i, near: L.slice(Math.max(0, i - 4), Math.max(0, i - 4) + 9) }; };
function twTable(rows, me) {
  return `<div class="tbl-wrap"><table><thead><tr><th class="l">会社</th><th>売上</th><th>利益率</th><th>ROE</th><th>時価総額</th><th>PBR</th><th>PER</th><th>売上の伸び</th></tr></thead><tbody>${rows.map(c =>
    `<tr${c.id === me ? ' class="me"' : ""}><td class="l">${c.id === me ? `<b>${esc(c.name)}</b>` : `<a href="#co=${c.id}">${esc(c.name)}</a>`}</td><td>${twYen(c.revenue)}</td><td>${pct(c.m)}</td><td>${pct(c.roe)}</td><td>${twYen(c.cap)}</td><td>${c.pbr != null ? c.pbr.toFixed(2) + "倍" : "—"}</td><td>${c.per != null ? c.per.toFixed(1) + "倍" : "—"}</td><td class="${cls(c.yoy)}">${signPct(c.yoy)}</td></tr>`).join("")}</tbody></table></div>`;
}
async function renderTw(id) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const want = location.hash;
  const [, U] = await Promise.all([loadTw(), loadUni(), fxReady]);
  if (location.hash !== want) return;
  const c = TW.byId[id];
  if (!c) { $("#app").innerHTML = '<p>この企業のデータはまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  document.title = `${c.name} | ${SITE}`;
  const sn = U?.sectors[c.sector] || "業種不明", { L, i, near } = twPeers(c), md = f => median(L.map(f)), adr = twAdr(id);
  const kpi = [["時価総額", twYen(c.cap), c.cap != null ? `株価 ${c.price.toLocaleString("ja-JP")}台湾ドル（${TW.d.price_date}）` : "株価か株式数のデータが足りません"], ["純資産", twYen(c.equity), c.pbr != null ? `PBR ${c.pbr.toFixed(2)}倍` : ""],
    ["売上（年）", twYen(c.revenue)], ["税引前利益率", pct(c.m)], ["ROE", pct(c.roe)], ["自己資本比率", pct(c.eqr)]];
  const vs = (l, v, m, f) => v == null || m == null ? "" : `<li><b>${l} ${f(v)}</b><span>台湾の${esc(sn)}の真ん中は ${f(m)}。</span></li>`;
  const [rev, op, pt, ni] = c.ytd, line = (l, v) => `<tr><td class="l">${l}</td><td>${moneyU(v, "TWD")}</td><td>${maYen(v, "TWD")}</td></tr>`;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 台湾 / ${esc(sn)} /</span><span>${esc(c.name)}</span></nav>
    <section class="co-hero"><div class="co-main">
        <div class="co-meta"><span class="badge tw">台湾 ${esc(c.code)}</span><span class="muted small">${c.board === "上市" ? "台湾証券取引所" : "店頭市場（上櫃）"}</span></div>
        <h1>${esc(c.name)}</h1>
        <p class="lead">${esc(c.full)}。台湾の${esc(sn)}${i >= 0 ? `で売上${i + 1}位（${L.length}社中）` : ""}${c.since ? `、${esc(c.since)}年設立` : ""}。</p>
        <div class="tags">${[c.per != null && `PER ${c.per.toFixed(1)}倍`, c.yield != null && `配当利回り ${pct(c.yield)}`, c.yoy != null && `今年の売上 ${signPct(c.yoy)}`].filter(Boolean).map(t => `<span>${esc(t)}</span>`).join("")}</div>
        <p class="sim-entry">${c.cap > 0 ? `<a class="btn-soft" href="#ma=${id}">M&Aで見る →</a>` : ""}${adr ? `<a class="btn-soft" href="#co=${adr}">過去の業績と未来予測（米国上場のページ）→</a>` : ""}</p></div>
      <div class="kpis">${kpi.map(([l, x, n], j) => `<div${j < 2 ? ' class="big"' : ""}><span>${l}</span><b>${x}</b>${n ? `<em>${esc(n)}</em>` : ""}</div>`).join("")}</div></section>
    <div class="co-body"><div class="co-left">
        <section class="panel"><h2>いまの業績（${TW.span}の累計）</h2>
          <div class="tbl-wrap"><table><thead><tr><th class="l"></th><th>台湾ドル</th><th>円の目安</th></tr></thead><tbody>${line("売上", rev)}${op != null ? line("営業利益", op) : ""}${pt != null ? line("税引前利益", pt) : ""}${line("純利益", ni)}</tbody></table></div>
          ${c.yoy != null ? `<p>${TW.mon}月までの今年の売上は、前の年の同じ期間より <b class="${cls(c.yoy)}">${signPct(c.yoy)}</b>。</p>` : ""}
          <ul class="points">${vs("利益率", c.m, md(x => x.m), pct)}${vs("ROE", c.roe, md(x => x.roe), pct)}${vs("PBR", c.pbr, md(x => x.pbr), x => x.toFixed(2) + "倍")}</ul></section>
        <section class="panel"><h2>大株主</h2>${c.big.length ? `<p>10%を超えて持つ株主として届け出ているのは、${c.big.map(b => `<b>${esc(b)}</b>`).join("、")} です。</p>` : "<p>10%を超えて持つ株主の届け出はありません。</p>"}<p class="note">公開データに載るのは名前だけで、何%持っているかは分かりません。</p></section>
        <section class="panel"><h2>買収するなら（ファンドを使わないやり方）</h2>${maHtml(maPlanTw(c))}</section>
        <section class="panel"><h2>同じ業種で規模が近い会社</h2>${twTable(near, id)}<p class="chips"><button type="button" class="chip" id="tw-sec">台湾の${esc(sn)}をすべて見る（${L.length}社）</button></p></section>
        <section class="panel">${twSrc()}${c.url ? `<p><a href="${esc(c.url)}" target="_blank" rel="noopener">会社サイト</a></p>` : ""}</section>
      </div><aside class="ask" id="co-ask"></aside></div>`;
  $("#tw-sec").onclick = () => { setMK("tw"); location.hash = "sec=" + c.sector; };
  askPanel($("#co-ask"), { target: id, title: `${c.name}に聞く`, note: "台湾の取引所の公開データから答えます。", base: { co: id }, placeholder: "例：買い手候補は？" });
  window.scrollTo(0, 0);
}

// ================================================================ 国の切り替えが「台湾」のときの一覧（#all・#sec=・#list）と、台湾のデータが無い画面の案内
async function renderTwList(h) {
  clearCharts();
  document.title = `台湾の上場企業 | ${SITE}`;
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const want = location.hash, [, U] = await Promise.all([loadTw(), loadUni(), fxReady]);
  if (location.hash !== want || MK !== "tw") return;
  const sec = h.match(/^sec=(\d+)/)?.[1], top = `<nav class="crumb"><a href="#">← 入口</a><span>/ 台湾</span></nav>`;
  if (!/^(all|sec=|list)/.test(h)) {
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>この画面は、日本とアメリカの会社だけです</h1><p class="lead">台湾の会社は、公開データにいちばん新しい四半期の決算しか無いため、未来予測・業界マップ・つながりはまだ作れません。</p>
      <p class="chips"><button type="button" class="chip" data-v="jp">日本で見る</button><button type="button" class="chip" data-v="all">日米で見る</button><a class="chip" href="#all">台湾の業種を見る</a><a class="chip" href="#ma">台湾の買収先を探す</a></p></section>`;
    $$("#app [data-v]").forEach(b => b.onclick = () => setMK(b.dataset.v));
    return;
  }
  if (sec || h === "list") {
    const L = TW.rows.filter(c => (!sec || c.sector === sec) && c.revenue != null).sort((a, b) => b.revenue - a.revenue); let n = 50;
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>台湾の${sec ? esc(U.sectors[sec]) : "上場企業"}</h1><p class="lead">${L.length.toLocaleString("ja-JP")}社を売上の大きい順に。${sec ? '<a href="#all">ほかの業種を見る</a>' : ""}</p></section><section class="panel"><div id="tw-l"></div><p id="tw-m"></p>${twSrc()}</section>`;
    const draw = () => { $("#tw-l").innerHTML = twTable(L.slice(0, n)); $("#tw-m").innerHTML = L.length > n ? '<button type="button" class="btn-soft">もっと見る</button>' : ""; const b = $("#tw-m button"); if (b) b.onclick = () => { n += 100; draw(); }; };
    draw();
  } else {
    const R = Object.entries(U.sectors).map(([k, l]) => { const L = TW.rows.filter(c => c.sector === k), m = f => median(L.map(f)); return { k, l, n: L.length, m: m(c => c.m), roe: m(c => c.roe), pbr: m(c => c.pbr), per: m(c => c.per), yoy: m(c => c.yoy) }; }).filter(r => r.n >= 3).sort((a, b) => b.n - a.n);
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>台湾の業種を並べる。</h1><p class="lead">台湾の上場企業 ${TW.rows.length.toLocaleString("ja-JP")}社。業種を押すと会社の一覧が出ます。</p></section>
      <section class="panel"><h2>業種ごとの真ん中の会社</h2><div class="tbl-wrap"><table><thead><tr><th class="l">業種</th><th>社数</th><th>利益率</th><th>ROE</th><th>PBR</th><th>PER</th><th>売上の伸び</th></tr></thead><tbody>${R.map(r =>
        `<tr><td class="l"><a href="#sec=${r.k}">${esc(r.l)}</a></td><td>${r.n}</td><td>${pct(r.m)}</td><td>${pct(r.roe)}</td><td>${num(r.pbr)}倍</td><td>${num(r.per, 1)}倍</td><td class="${cls(r.yoy)}">${signPct(r.yoy)}</td></tr>`).join("")}</tbody></table></div>${twSrc()}</section>`;
  }
  window.scrollTo(0, 0);
}

// ================================================================ 質問欄（ask.js の answerQuestion から先に呼ばれる）。台湾の話でなければ null
const TW_MET = { size: ["売上", c => c.revenue, "yen"], margin: ["税引前利益率", c => c.m, "pct"], roe: ["ROE", c => c.roe, "pct"], equity: ["自己資本比率", c => c.eqr, "pct"], net: ["純利益", c => c.ni, "yen"], netassets: ["純資産", c => c.equity, "yen"],
  mcap: ["時価総額", c => c.cap, "yen"], pbr: ["PBR", c => c.pbr, "x"], growth: ["今年の売上の伸び", c => c.yoy, "sign"], recent: ["今年の売上の伸び", c => c.yoy, "sign"], cagr: ["今年の売上の伸び", c => c.yoy, "sign"] };
const twFmt = (v, f) => v == null ? "—" : f === "yen" ? maYen(v, "TWD") : f === "x" ? v.toFixed(2) + "倍" : f === "sign" ? signPct(v) : pct(v);
async function ansTw(q, P, base = {}) {
  if (MA_WORDS.test(qn(q))) P.cos = P.cos.map(id => TW.byId[TW_ADR[id]]?.cap ? TW_ADR[id] : id); // M&A の話なら、米国上場のページではなく台湾の株価がある側で答える
  const ids = P.cos.length ? P.cos : base.co && isTw(base.co) && !P.sectors.length && !P.groups.length && !P.markets.length ? [base.co] : [], tw = ids.filter(isTw);
  const about = /台湾|台灣/.test(q) && !P.cos.length && !P.markets.length && !/子会社|進出|拠点|海外|現地|工場/.test(q);
  if (!tw.length && !about) return null;
  await Promise.all([loadTw(), loadMA()]);
  const src = "台湾の取引所の公開データをその場で集計した回答", note = `<p class="qa-note">${esc(twBasis())}です。</p>`;
  if (tw.length) {
    P.cos = ids;
    if (MA_WORDS.test(qn(q))) {
      const r = await ansMA(q, P, [], base); if (r) return r;
      const c = TW.byId[tw[0]], p = maPlanTw(c);
      return { a: [`**${nm(c)}を買収するなら、ファンドを使わないやり方**`, ...p.methods.map((m, i) => `${i + 1}. **${m.name}**: ${m.why[0] || m.how}`)].join("\n"), html: maHtml(p) + more(`#ma=${c.id}`, "買い手候補・試算を見る"), src, chips: [`${nm(c)}の買い手候補は？`] };
    }
    if (ids.length > 1) {
      const cs = ids.map(i => MA.byId[i]).filter(Boolean);
      if (cs.length > 1) return { a: `**${cs.map(maName).join("と")}を比べると**\n売上が大きいのは ${maName(cs.slice().sort((a, b) => (b.revY || 0) - (a.revY || 0))[0])}、利益率が高いのは ${maName(cs.slice().sort((a, b) => (b.m ?? -9) - (a.m ?? -9))[0])} です。`,
        html: qaTable(cs, [{ h: "会社", l: 1, v: c => `<a href="#co=${c.id}">${esc(maName(c))}</a>` }, { h: "売上", v: c => maYen(c.rev, c.cur) }, { h: "利益率", v: c => pct(c.m) }, { h: "時価総額", v: c => c.est ? "—" : maYen(c.cap, c.cur) }, { h: "PBR", v: c => twFmt(c.pbr, "x") }]) + `<p class="qa-note">台湾の会社の${esc(twBasis())}です。</p>`, src, chips: [`${maName(cs[0])}が${maName(cs[1])}を買収したら？`] };
    }
    const c = TW.byId[tw[0]], n = nm(c), { L, i } = twPeers(c), sn = P.U.sectors[c.sector] || "", t = P.topics, lines = [`**${n}**（台湾・${sn}）`], met = P.met.map(m => TW_MET[m.key] || null);
    if (typeof FC_WORDS !== "undefined" && FC_WORDS.test(qn(q))) lines.push("台湾の会社は、過去の決算がまだそろっていないため、未来予測の対象に入れていません。");
    else if (t.includes("holders") || t.includes("parent") || t.includes("group")) lines.push(c.big.length ? `10%を超えて持つ株主として届け出ているのは ${c.big.join("、")} です。何%持っているかは公開データに載っていません。` : "10%を超えて持つ株主の届け出はありません。");
    else if (P.met.length && !met.some(Boolean)) lines.push(`${P.met[0].label}は、台湾の公開データには載っていません。`);
    else if (["dx", "strategy", "tech", "risks", "segments", "regions", "nodata", "history", "business"].some(k => t.includes(k)) || P.dx) lines.push("事業の中身・戦略・過去の推移は、台湾の会社についてはまだ集めていません。いま分かる数字は次のとおりです。");
    met.filter(Boolean).forEach(([l, f, k]) => { const r = L.filter(x => f(x) != null).sort((a, b) => f(b) - f(a)); lines.push(`- ${l}: **${twFmt(f(c), k)}**（台湾の${sn} ${r.length}社中 ${r.indexOf(c) + 1 || "—"}位、真ん中は ${twFmt(median(r.map(f)), k)}）`); });
    if (!met.some(Boolean)) lines.push(`- 売上（年）: ${maYen(c.revenue, "TWD")}${i >= 0 ? `（台湾の${sn} ${L.length}社中 ${i + 1}位）` : ""}`, `- 税引前利益率 ${pct(c.m)}・ROE ${pct(c.roe)}・自己資本比率 ${pct(c.eqr)}`, `- 時価総額 ${maYen(c.cap, "TWD")}・PER ${c.per != null ? c.per.toFixed(1) + "倍" : "—"}・PBR ${twFmt(c.pbr, "x")}・配当利回り ${pct(c.yield)}`, c.yoy != null ? `- ${TW.mon}月までの今年の売上: 前年の同じ期間より ${signPct(c.yoy)}` : "");
    return { a: lines.filter(Boolean).join("\n"), html: (t.includes("peers") ? twTable(twPeers(c).near, c.id) : "") + more(`#co=${c.id}`, "会社ページを見る") + note, src, chips: [`${n}の買い手候補は？`, `${n}の買収先候補は？`, `${n}の株主構成は？`] };
  }
  // 「台湾の半導体で利益率が高い会社は？」: 業種・事業で絞って並べる
  const secs = P.groups.length ? ["2050", "8050"] : P.sectors, biz = P.biz.filter(b => b !== "overseas" && TW.rows.some(c => c.biz.includes(b)));
  const byBiz = biz.length && TW.rows.filter(c => c.biz.some(b => biz.includes(b))), semi = /半導体/.test(q);
  const rows = (semi ? TW.rows.filter(c => c.biz.includes("semis")) : secs.length ? TW.rows.filter(c => secs.includes(c.sector)) : byBiz || TW.rows).filter(c => c.revenue != null);
  const label = "台湾の" + (semi ? "半導体・電子部品" : secs.length ? secs.map(s => P.U.sectors[s]).join("・") : byBiz ? biz.map(b => P.O.business_types[b]).join("・") : "上場企業"), md = f => median(rows.map(f));
  const deal = MA_WORDS.test(qn(q)) || P.met.some(m => m.key === "takeover"), known = P.met.map(m => TW_MET[m.key]).find(Boolean);
  if (P.met.length && !known && !deal) return { a: `**${label}**\n${P.met[0].label}は、台湾の公開データには載っていません。売上・利益率・ROE・時価総額・PBR・売上の伸びなら答えられます。`, html: "", src, chips: ["台湾の半導体で利益率が高い会社は？", "台湾で時価総額が大きい会社は？"] };
  const [ml, f, k] = deal ? ["PBR", c => c.pbr, "x"] : known || TW_MET.size, low = deal || P.low, min = k === "yen" ? 0 : 1e10;
  const top = rows.filter(c => f(c) != null && toYen(c.revenue, "TWD") >= min && (!deal || (c.ni > 0 && c.cap > 0))).sort((a, b) => low ? f(a) - f(b) : f(b) - f(a)).slice(0, 10);
  if (!top.length) return { a: `**${label}**\n当てはまる会社が見つかりませんでした。`, html: "", src };
  return { a: `**${label}（${rows.length.toLocaleString("ja-JP")}社）**\n${deal ? "黒字で売上100億円以上の会社を、純資産に対して株価が安い順に並べました。" : `${ml}が${low ? (k === "yen" ? "小さい" : "低い") : k === "yen" ? "大きい" : "高い"}順では ${top.slice(0, 3).map(c => `${nm(c)}（${twFmt(f(c), k)}）`).join("、")} です。`}\n真ん中の会社は、利益率 ${pct(md(c => c.m))}・ROE ${pct(md(c => c.roe))}・PBR ${twFmt(md(c => c.pbr), "x")}。`,
    html: twTable(top) + note + (min ? `<p class="qa-note">並べたのは年の売上が100億円以上の会社です。</p>` : ""), src, chips: top.slice(0, 2).map(c => `${nm(c)}の買い手候補は？`) };
}
