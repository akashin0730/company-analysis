"use strict";
// 欧州の上場企業 — data/u/eu.json（scripts/europe.py、filings.xbrl.org の年次報告書）を読む。ID は EU_＋LEI。
// 決算は直近2年だけ、株価は無い（自動で取ってよい無料の情報源が見つからない）ので、時価総額は決算からの推定。どの画面でも「推定」と書く。
// 台湾（tw.js）と同じく、日米の順位・中央値・つながり・未来予測には混ぜず、M&A（ma.js・homema.js）には同じ形の行（euMaRow）で加わる。

let EU = null;
const isEu = id => /^EU_/.test(id);
// 米国にも上場している会社（US_SHEL → EU_…）。過去の業績と未来予測は米国側のページにある
const euOf = id => EU?.adr[id];
// 日本語のふつうの言葉や、ほかの会社・サービスの名前と重なる呼び名。質問に欧州か国の名前があるときだけ会社として読む
const EU_WORD = new Set(["ネクスト", "フューチャー", "コンパス", "ジャスト", "オリオン", "ソーラー", "ジャンボ", "エボリューション", "アルバ", "スミス", "マン", "ボルボ", "オランジュ", "タイタン", "パンドラ", "リプライ", "バークレー", "ハンティング", "シニア", "ワイズ", "センサ", "クエスト", "フェニックス", "フューチャ", "プラン", "カルマ",
  "next", "future", "just", "man", "senior", "wise", "solar", "group", "elia", "nos", "rs", "me", "ip", "go", "gap", "plan", "capital", "one", "record", "reach", "personal", "reply", "orange", "evolution", "embracer", "impact", "link", "kid", "sol", "it", "ai", "ax", "ast", "tt", "cs", "ab", "pg", "gb", "ig", "im", "sp", "ses", "sig", "eg", "ep", "bim", "ict", "esg", "roe", "per", "pbr", "tob", "mbo", "dx", "ev", "ir", "hr", "ma", "bp"].map(w => w.toLowerCase()));
const EU_Q = /欧州|ヨーロッパ|英国|イギリス|フランス|イタリア|スペイン|オランダ|スウェーデン|デンマーク|ノルウェー|フィンランド|ベルギー|オーストリア|アイルランド|ポルトガル|ギリシャ/;
const EU_CTRY = { AT: "オーストリア", PT: "ポルトガル", HU: "ハンガリー", IS: "アイスランド", LT: "リトアニア", HR: "クロアチア", SK: "スロバキア", SI: "スロベニア", PL: "ポーランド", EE: "エストニア", MT: "マルタ", RO: "ルーマニア", LV: "ラトビア", CZ: "チェコ", BG: "ブルガリア" };
const euCtry = c => EU_CTRY[c.ctry] || CTRY_JA[c.ctry] || "欧州";
const EU_BIG = ["GB", "FR", "SE", "IT", "NL", "ES", "DK", "NO", "FI", "BE", "AT", "IE", "GR", "PT"]; // 質問で国ごとに絞れる国
// せまい欄用の円（14.9兆円・8,154億円）
const euYen = c => v => { const y = toYen(v, c.cur); return y == null ? "—" : Math.abs(y) >= 1e12 ? (y / 1e12).toFixed(1) + "兆円" : Math.abs(y) < 1e10 && y ? (y / 1e8).toFixed(1) + "億円" : bigYen(y); };

async function loadEu() {
  if (EU) return EU;
  const d = await getJSON("data/u/eu.json");
  const M = x => x == null ? null : x * 1e6;
  const rows = (d?.companies || []).map(r => {
    const g = Object.fromEntries(d.fields.map((f, i) => [f, r[i]])), [pEnd, ...pv] = g.prev || [], p = pv.map(M), rev = M(g.rev), ni = M(g.ni), eq = M(g.eq), ta = M(g.ta), pr = M(g.pt) ?? M(g.op), m = rev > 0 && pr != null ? pr / rev : null;
    return { id: "EU_" + g.lei, name: g.ja?.[0] || g.name, en: g.name, full: g.full, ja: g.ja || [], market: "eu", ctry: g.ctry, currency: g.cur, cur: g.cur, sector: g.sec, biz: g.biz || [], end: g.end, us: g.us, url: g.url, eps: g.eps,
      revenue: rev, op: M(g.op), pt: M(g.pt), ni, equity: eq, assets: ta, cash: M(g.cash), ocf: M(g.ocf), div: M(g.div), prev: g.prev ? { end: pEnd, revenue: p[0], op: p[1], pt: p[2], ni: p[3], equity: p[4] } : null,
      cap: M(g.cap), how: g.how, mult: g.mult, m: m != null && Math.abs(m) <= 1 ? m : null, roe: eq > 0 && ni != null ? ni / eq : null, eqr: ta > 0 && eq != null ? eq / ta : null, g: rev > 0 && p[0] > 0 ? rev / p[0] - 1 : null };
  });
  return EU = { rows, byId: Object.fromEntries(rows.map(c => [c.id, c])), d: d || {}, adr: Object.fromEntries(rows.filter(c => c.us).map(c => [c.us, c.id])) };
}
const euHow = () => "「純利益 × 日米の同業大手のPER」など、決算から";
// 時価総額の推定のしかた。c は loadEu の行か euMaRow
function euEstNote(c) {
  const x = `${(c.mult ?? 0).toFixed(1)}倍`;
  const how = { per: `純利益に、同じ業種の日本と米国の大手のPER（中央値の間をとって${x}）を掛けた`, one: `事業の売却益などで純利益が税引前の利益より大きい年なので、税引前の利益の75%に、同業大手のPER（${x}）を掛けた`, low: `純利益が小さい年なので、純資産に同業大手のPBR（${x}）を掛けた額の半分とした`, high: `純利益が大きすぎる年なので、純資産に同業大手のPBR（${x}）を掛けた額の4倍を上限とした`,
    loss: `直近の決算が赤字なので、純資産に同業大手のPBR（${x}）を掛けた額の半分とした`, nav: "不動産や投資の会社は資産を時価に近い値で載せているので、純資産と同じとした" }[c.how];
  return `${nm(c)}は上場していますが、株価のデータが無いため、時価総額は${how}推定です。実際の2倍や半分になることもあります。`;
}

// M&A の1行。株主の持ち分は公開データに無い
function euMaRow(c) {
  const k = FX[c.cur], biz = c.biz.filter(b => !MA_BIZ_SKIP.has(b)), fin = MA_FIN.has(c.sector);
  return { id: c.id, name: c.name, sec: c.sector, cur: c.cur, currency: c.cur, market: "eu", ctry: c.ctry, code: euCtry(c), est: true, how: c.how, mult: c.mult, fy: c.end.slice(0, 7), rev: c.revenue, op: c.op ?? c.pt, ni: c.ni, eq: c.equity, cash: c.cash, ocf: c.ocf, cap: c.cap, price: null, m: c.m, g: c.g,
    payout: c.ni > 0 && c.div != null ? Math.abs(c.div) / c.ni : null, revY: c.revenue == null ? null : c.revenue * k, capY: c.cap * k, eqY: c.equity * k, fin, pbr: null, per: null, cashR: !fin && c.cash != null ? c.cash / c.cap : null, shares: c.eps > 0 && c.ni > 0 ? c.ni / c.eps : null, // 株式数は 純利益 ÷ 1株利益
   
    biz, main: biz, live: null, ja: [...c.ja, c.en, c.full], fk: null };
}
// 欧州の会社を買う方法。英国は独自の買収ルール（テイクオーバー・コード）、ほかは EU の公開買付指令に沿った各国の法律
function maPlanEu(c) {
  const gb = c.ctry === "GB" || c.ctry === "IE", capY = c.cap != null ? toYen(c.cap, c.cur) : 0, M = [];
  const all = c.cap != null ? `全株なら約 ${maYen(c.cap * (1 + MA_PREM), c.cur).replace(/^約/, "")}（推定の時価総額に3割上乗せ）` : "", add = (key, fit, name, how, why, care) => M.push({ key, fit, name, how, why: why.filter(Boolean), care });
  if (gb) add("merger", 3, "会社と合意して、全株を一度に取得する（スキーム・オブ・アレンジメント）", "相手の取締役会と合意し、株主総会で議決権の75%以上の賛成と裁判所の認可を得て、100%を取得します。英国とアイルランドの友好的な買収では、この形が多く使われます。", [all, "成立すれば、反対した株主の分も含めて全株が手に入る"], "相手の取締役会の賛成が前提です。");
  add("tob", gb ? 2 : 3, "公開買付け（TOB）で買い集める", `期間と値段を決めて、すべての株主から株を買い取ります。持ち株が${gb ? "30%" : "一定の割合（多くの国で30%か3分の1）"}に達すると、残りの株主全員に買付けを申し出る義務が生じます。`, [gb ? "" : all], "9割前後まで集まれば、残りの株を強制的に買い取れる国がほとんどです。割合は国によって違います。");
  add("block", 2, "創業家や大株主と話をつけてから始める", "欧州は、創業家・財団・国が大きな割合を持つ会社が多くあります。まとまった株を持つ相手と先に合意します。", ["先に合意できれば、成立の見通しが立ちやすい"], "議決権が多い種類の株を創業家が持つ会社では、株数が多くても経営権を取れないことがあります。大株主の持ち分は、このサイトのデータにはありません。");
  add("step", 2, "資本業務提携から始めて、段階的に買い増す", "一部を持ち、共同事業の実績を作ります。", ["相手の経営陣や従業員の代表の理解を得やすい"], "数%を超えて持つと、保有の届出が必要です（多くの国で3〜5%から）。");
  return { methods: M.sort((a, b) => b.fit - a.fit), cap: c.cap, capY, caution: "EU の各国と英国には、国の安全にかかわる分野（防衛・エネルギー・通信・半導体など）への外国からの投資を審査する制度があります。規模が大きいときは、EU や英国の独占禁止法の審査も必要です。" };
}
function euCautions(b, t, to, held) {
  const out = ["値段は、株価ではなく決算から推定したものです。実際の時価総額を確かめてから判断してください。純利益に業種ごとの倍率を掛けて推定しているため、「元が取れるまで」の年数は同じ業種の会社どうしでほぼ同じになり、割安かどうかの比較には使えません。"];
  if (to >= 0.3 && held < 0.3) out.push(`${euCtry(t)}の上場会社の株を${t.ctry === "GB" || t.ctry === "IE" ? "30%" : "一定の割合（多くの国で30%か3分の1）"}以上持つと、残りの株主全員への買付けの申し出が義務になります。`);
  if (b.market !== "eu") out.push("海外の会社が買うときは、国の安全にかかわる分野だと投資の審査があります。規模が大きければ、EU や英国の独占禁止法の届出も要ります。為替でも買う金額が変わります。");
  return out;
}

// ================================================================ 会社ページ（#co=EU_…）
const euSrc = c => `<p class="note">出典: XBRL International の <a href="https://filings.xbrl.org/" target="_blank" rel="noopener">filings.xbrl.org</a> にある年次報告書（ESEF）を加工して作成。${c?.url ? `<a href="https://filings.xbrl.org${encodeURI(c.url)}" target="_blank" rel="noopener">この会社のデータ</a>。` : ""}円は${FX_AS_OF}の為替で換算しています。業種は会社名と事業の説明から当てはめたもので、ずれることがあります。ドイツなど、このデータに報告書が載っていない国の会社は入っていません。</p>`;
const euPeers = c => { const y = x => toYen(x.revenue, x.cur), L = EU.rows.filter(x => x.sector === c.sector && x.revenue != null).sort((a, b) => y(b) - y(a)), i = L.findIndex(x => x.id === c.id); return { L, i, near: L.slice(Math.max(0, i - 4), Math.max(0, i - 4) + 9) }; };
function euTable(rows, me) {
  return `<div class="tbl-wrap"><table><thead><tr><th class="l">会社</th><th class="l">国</th><th>売上</th><th>利益率</th><th>ROE</th><th>時価総額（推定）</th><th>売上の伸び</th></tr></thead><tbody>${rows.map(c =>
    `<tr${c.id === me ? ' class="me"' : ""}><td class="l">${c.id === me ? `<b>${esc(c.name)}</b>` : `<a href="#co=${c.id}">${esc(c.name)}</a>`}</td><td class="l">${esc(euCtry(c))}</td><td>${euYen(c)(c.revenue)}</td><td>${pct(c.m)}</td><td>${pct(c.roe)}</td><td>${euYen(c)(c.cap)}</td><td class="${cls(c.g)}">${signPct(c.g)}</td></tr>`).join("")}</tbody></table></div>`;
}
async function renderEu(id) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const want = location.hash;
  const [, U] = await Promise.all([loadEu(), loadUni(), fxReady]);
  if (location.hash !== want) return;
  const c = EU.byId[id];
  if (!c) { $("#app").innerHTML = '<p>この企業のデータはまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  document.title = `${c.name} | ${SITE}`;
  const sn = U?.sectors[c.sector] || "業種不明", { L, i, near } = euPeers(c), md = f => median(L.map(f)), y = euYen(c), P = c.prev;
  const kpi = [["時価総額（推定）", y(c.cap), c.cap != null ? "株価ではなく決算からの目安" : "推定に使える数字が足りません"], ["純資産", y(c.equity), ""], ["売上（年）", y(c.revenue)], [c.pt != null ? "税引前利益率" : "営業利益率", pct(c.m)], ["ROE", pct(c.roe)], ["自己資本比率", pct(c.eqr)]];
  const vs = (l, v, m, f) => v == null || m == null ? "" : `<li><b>${l} ${f(v)}</b><span>欧州の${esc(sn)}の真ん中は ${f(m)}。</span></li>`;
  const line = (l, k) => c[k] == null ? "" : `<tr><td class="l">${l}</td>${P ? `<td>${moneyU(P[k], c.cur)}</td>` : ""}<td>${moneyU(c[k], c.cur)}</td><td>${maYen(c[k], c.cur)}</td></tr>`;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 欧州 / ${esc(sn)} /</span><span>${esc(c.name)}</span></nav>
    <section class="co-hero"><div class="co-main">
        <div class="co-meta"><span class="badge eu">欧州 ${esc(euCtry(c))}</span><span class="muted small">${esc(ym(c.end))} 期</span></div>
        <h1>${esc(c.name)}</h1>
        <p class="lead">${esc(c.full)}。${c.sector ? `欧州の${esc(sn)}${i >= 0 && L.length > 2 ? `で売上${i + 1}位（データのある${L.length}社中）` : ""}。` : ""}</p>
        <div class="tags">${[c.g != null && `売上の伸び ${signPct(c.g)}`, c.cash != null && !MA_FIN.has(c.sector) && `現金 ${y(c.cash)}`].filter(Boolean).map(t => `<span>${esc(t)}</span>`).join("")}</div>
        <p class="sim-entry">${c.cap > 0 ? `<a class="btn-soft" href="#ma=${id}">M&Aで見る →</a>` : ""}${c.us ? `<a class="btn-soft" href="#co=${c.us}">過去の業績と未来予測（米国上場のページ）→</a>` : ""}</p></div>
      <div class="kpis">${kpi.map(([l, x, n], j) => `<div${j < 2 ? ' class="big"' : ""}><span>${l}</span><b>${x}</b>${n ? `<em>${esc(n)}</em>` : ""}</div>`).join("")}</div></section>
    <div class="co-body"><div class="co-left">
        <section class="panel"><h2>直近の業績</h2>
          <div class="tbl-wrap"><table><thead><tr><th class="l"></th>${P ? `<th>${esc(ym(P.end))} 期</th>` : ""}<th>${esc(ym(c.end))} 期</th><th>円の目安</th></tr></thead><tbody>${line("売上", "revenue")}${line("営業利益", "op")}${line("税引前利益", "pt")}${line("純利益", "ni")}${line("純資産", "equity")}</tbody></table></div>
          <ul class="points">${vs("利益率", c.m, md(x => x.m), pct)}${vs("ROE", c.roe, md(x => x.roe), pct)}</ul></section>
        ${c.cap > 0 ? `<section class="panel"><h2>時価総額は、決算からの推定です</h2><p>${esc(euEstNote(c))}</p></section>` : ""}
        <section class="panel"><h2>買収するなら（ファンドを使わないやり方）</h2>${maHtml(maPlanEu(c))}</section>
        ${c.sector ? `<section class="panel"><h2>同じ業種で規模が近い会社</h2>${euTable(near, id)}<p class="chips"><button type="button" class="chip" id="eu-sec">欧州の${esc(sn)}をすべて見る（${L.length}社）</button></p></section>` : ""}
        <section class="panel">${euSrc(c)}</section>
      </div><aside class="ask" id="co-ask"></aside></div>`;
  const s = $("#eu-sec"); if (s) s.onclick = () => { setMK("eu"); location.hash = "sec=" + c.sector; };
  askPanel($("#co-ask"), { target: id, title: `${c.name}に聞く`, note: "欧州の年次報告書のデータから答えます。", base: { co: id }, placeholder: "例：買い手候補は？" });
  window.scrollTo(0, 0);
}

// ================================================================ 国の切り替えが「欧州」のときの一覧（#all・#sec=・#list）と、データが無い画面の案内
async function renderEuList(h) {
  clearCharts();
  document.title = `欧州の上場企業 | ${SITE}`;
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const want = location.hash, [, U] = await Promise.all([loadEu(), loadUni(), fxReady]);
  if (location.hash !== want || MK !== "eu") return;
  const sec = h.match(/^sec=(\d+)/)?.[1], top = `<nav class="crumb"><a href="#">← 入口</a><span>/ 欧州</span></nav>`;
  if (!/^(all|sec=|list)/.test(h)) {
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>この画面は、日本とアメリカの会社だけです</h1><p class="lead">欧州の会社は、まだ直近2年分の決算しか無いため、未来予測・業界マップ・つながりは作れません。</p>
      <p class="chips"><button type="button" class="chip" data-v="jp">日本で見る</button><button type="button" class="chip" data-v="all">日米で見る</button><a class="chip" href="#all">欧州の業種を見る</a><a class="chip" href="#ma">欧州の買収先を探す</a></p></section>`;
    $$("#app [data-v]").forEach(b => b.onclick = () => setMK(b.dataset.v));
    return;
  }
  if (sec || h === "list") {
    const L = EU.rows.filter(c => (!sec || c.sector === sec) && c.revenue != null).sort((a, b) => toYen(b.revenue, b.cur) - toYen(a.revenue, a.cur)); let n = 50;
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>欧州の${sec ? esc(U.sectors[sec]) : "上場企業"}</h1><p class="lead">${L.length.toLocaleString("ja-JP")}社を売上の大きい順に。${sec ? '<a href="#all">ほかの業種を見る</a>' : ""}</p></section><section class="panel"><div id="eu-l"></div><p id="eu-m"></p>${euSrc()}</section>`;
    const draw = () => { $("#eu-l").innerHTML = euTable(L.slice(0, n)); $("#eu-m").innerHTML = L.length > n ? '<button type="button" class="btn-soft">もっと見る</button>' : ""; const b = $("#eu-m button"); if (b) b.onclick = () => { n += 100; draw(); }; };
    draw();
  } else {
    const R = Object.entries(U.sectors).map(([k, l]) => { const L = EU.rows.filter(c => c.sector === k), m = f => median(L.map(f)); return { k, l, n: L.length, m: m(c => c.m), roe: m(c => c.roe), eqr: m(c => c.eqr), g: m(c => c.g) }; }).filter(r => r.n >= 3).sort((a, b) => b.n - a.n);
    $("#app").innerHTML = `${top}<section class="ind-hero"><h1>欧州の業種を並べる。</h1><p class="lead">欧州の上場企業 ${EU.rows.length.toLocaleString("ja-JP")}社。業種を押すと会社の一覧が出ます。</p></section>
      <section class="panel"><h2>業種ごとの真ん中の会社</h2><div class="tbl-wrap"><table><thead><tr><th class="l">業種</th><th>社数</th><th>利益率</th><th>ROE</th><th>自己資本比率</th><th>売上の伸び</th></tr></thead><tbody>${R.map(r =>
        `<tr><td class="l"><a href="#sec=${r.k}">${esc(r.l)}</a></td><td>${r.n}</td><td>${pct(r.m)}</td><td>${pct(r.roe)}</td><td>${pct(r.eqr)}</td><td class="${cls(r.g)}">${signPct(r.g)}</td></tr>`).join("")}</tbody></table></div>${euSrc()}</section>`;
  }
  window.scrollTo(0, 0);
}
// 入口の「買収マップ」の代わり。値段が推定なので、割安さや元が取れる年数では並べず、規模の順に出す
function euHomeMap(el, S, secs, choose, redraw) {
  const O = MA.O, sec = O.sectors[S.sec] ? S.sec : "2050", L = MA.rows.filter(c => c.market === "eu" && c.sec === sec && c.ni > 0).sort((a, b) => b.capY - a.capY), chips = secs.filter(s => O.sectors[s]);
  el.innerHTML = `<section class="panel"><h2>欧州の会社から、買収先を探す</h2><p class="muted small">${esc(O.sectors[sec])}の黒字の会社 ${L.length.toLocaleString("ja-JP")}社を、推定の時価総額が大きい順に。押すと上の試算の相手になります。</p>
      <div class="chips hm-secs">${chips.map(s => `<button type="button" class="chip" data-s="${s}" aria-pressed="${s === sec}">${esc(O.sectors[s])}</button>`).join("")}<select aria-label="ほかの業種" id="hm-sec"><option value="">ほかの業種</option>${Object.entries(O.sectors).filter(([k]) => !chips.includes(k)).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select></div>
      <div class="tbl-wrap"><table><thead><tr><th class="l">会社</th><th class="l">国</th><th>売上</th><th>利益率</th><th>買う金額（推定）</th></tr></thead><tbody>${L.slice(0, 15).map(c => `<tr><td class="l"><a href="#ma=${c.id}" data-to="${c.id}">${esc(maName(c))}</a></td><td class="l">${esc(c.code)}</td><td>${c.revY == null ? "—" : bigYen(c.revY)}</td><td>${pct(c.m)}</td><td>${bigYen(c.capY * (1 + MA_PREM))}</td></tr>`).join("")}</tbody></table></div>
      <a class="fcx-more" href="#ma">条件を細かく決めて探す →</a><p class="note">欧州の会社は株価のデータが無いため、買う金額は${euHow()}推定した時価総額に3割上乗せした目安です。</p></section>${hmLive()}${maNote()}`;
  $$(".hm-secs [data-s]", el).forEach(b => b.onclick = () => { S.sec = b.dataset.s; redraw(); });
  const sl = $("#hm-sec", el); sl.value = chips.includes(sec) ? "" : sec; sl.onchange = () => { if (sl.value) { S.sec = sl.value; redraw(); } };
  $$("[data-to]", el).forEach(a => a.onclick = e => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); choose(a.dataset.to); });
}

// ================================================================ 質問欄（ask.js の answerQuestion から呼ばれる）。欧州の話でなければ null
const EU_MET = { size: ["売上", c => c.revenue, "yen"], margin: ["利益率", c => c.m, "pct"], roe: ["ROE", c => c.roe, "pct"], equity: ["自己資本比率", c => c.eqr, "pct"], net: ["純利益", c => c.ni, "yen"], netassets: ["純資産", c => c.equity, "yen"],
  mcap: ["時価総額（推定）", c => c.cap, "yen"], growth: ["売上の伸び（前の年から）", c => c.g, "sign"], recent: ["売上の伸び（前の年から）", c => c.g, "sign"], cagr: ["売上の伸び（前の年から）", c => c.g, "sign"] };
const euFmt = (c, v, f) => v == null ? "—" : f === "yen" ? maYen(v, c.cur) : f === "sign" ? signPct(v) : pct(v);
async function ansEu(q, P, base = {}) {
  await loadMA();
  const deal = MA_WORDS.test(qn(q)); // M&A の話なら、米国上場のページではなく、値段の推定がある欧州側で答える
  if (deal) P.cos = P.cos.map(id => !MA.byId[id] && MA.byId[euOf(id)] ? euOf(id) : id);
  const ids = P.cos.length ? P.cos : base.co && isEu(base.co) && !P.sectors.length && !P.groups.length && !P.markets.length ? [base.co] : [], eu = ids.filter(isEu);
  const cc = EU_BIG.filter(k => q.includes(EU_CTRY[k] || CTRY_JA[k]) || (k === "GB" && q.includes("イギリス"))), about = (/欧州|ヨーロッパ/.test(q) || cc.length) && !P.cos.length && !P.markets.length && !/子会社|進出|拠点|海外|現地|工場|比べ|比較/.test(q);
  if (!eu.length && !about) return null;
  const src = "欧州の年次報告書（filings.xbrl.org）をその場で集計した回答";
  if (eu.length) {
    P.cos = ids;
    if (deal) {
      const r = await ansMA(q, P, [], base); if (r) return r;
      const c = EU.byId[eu[0]], p = maPlanEu(c);
      return { a: [`**${nm(c)}を買収するなら、ファンドを使わないやり方**`, ...p.methods.map((m, i) => `${i + 1}. **${m.name}**: ${m.why[0] || m.how}`)].join("\n"), html: maHtml(p) + more(`#ma=${c.id}`, "買い手候補・試算を見る") + `<p class="qa-note">${esc(euEstNote(c))}</p>`, src, chips: [`${nm(c)}の買い手候補は？`] };
    }
    if (ids.length > 1) {
      const cs = ids.map(i => MA.byId[i] || MA.byId[euOf(i)]).filter(Boolean);
      if (cs.length > 1) return { a: `**${cs.map(maName).join("と")}を比べると**\n売上が大きいのは ${maName(cs.slice().sort((a, b) => (b.revY || 0) - (a.revY || 0))[0])}、利益率が高いのは ${maName(cs.slice().sort((a, b) => (b.m ?? -9) - (a.m ?? -9))[0])} です。`,
        html: qaTable(cs, [{ h: "会社", l: 1, v: c => `<a href="#co=${c.id}">${esc(maName(c))}</a>` }, { h: "売上", v: c => maYen(c.rev, c.cur) }, { h: "利益率", v: c => pct(c.m) }, { h: "純利益", v: c => maYen(c.ni, c.cur) }, { h: "時価総額", v: c => c.cap == null ? "—" : maYen(c.cap, c.cur) + (c.est ? "（推定）" : "") }]), src, chips: [`${maName(cs[0])}が${maName(cs[1])}を買収したら？`] };
    }
    const c = EU.byId[eu[0]], n = nm(c), { L, i } = euPeers(c), sn = P.U.sectors[c.sector] || "業種不明", t = P.topics, lines = [`**${n}**（${euCtry(c)}・${sn}、${ym(c.end)} 期）`], met = P.met.map(m => EU_MET[m.key] || null);
    if (typeof FC_WORDS !== "undefined" && FC_WORDS.test(qn(q))) lines.push("欧州の会社は、まだ直近2年分の決算しか無いため、未来予測の対象に入れていません。");
    else if (["holders", "parent", "group"].some(k => t.includes(k))) lines.push("大株主やグループ会社は、欧州の会社についてはまだ集めていません。");
    else if (P.met.length && !met.some(Boolean)) lines.push(`${P.met[0].label}は、欧州の会社についてはまだ集めていません。`);
    else if (["dx", "strategy", "tech", "risks", "segments", "regions", "nodata", "history", "business"].some(k => t.includes(k)) || P.dx) lines.push("事業の中身・戦略・長い期間の推移は、欧州の会社についてはまだ集めていません。いま分かる数字は次のとおりです。");
    met.filter(Boolean).forEach(([l, f, k]) => { const y = x => k === "yen" ? toYen(f(x), x.cur) : f(x), r = L.filter(x => f(x) != null).sort((a, b) => y(b) - y(a)), md = median(r.map(y)); lines.push(`- ${l}: **${euFmt(c, f(c), k)}**（欧州の${sn} ${r.length}社中 ${r.indexOf(c) + 1 || "—"}位、真ん中は ${k === "yen" ? bigYen(md) : euFmt(c, md, k)}）`); });
    if (!met.some(Boolean)) lines.push(`- 売上: ${maYen(c.revenue, c.cur)}${i >= 0 ? `（欧州の${sn} ${L.length}社中 ${i + 1}位）` : ""}${c.g != null ? `、前の年から ${signPct(c.g)}` : ""}`, `- 利益率 ${pct(c.m)}・ROE ${pct(c.roe)}・自己資本比率 ${pct(c.eqr)}`, c.cap != null ? `- 時価総額 ${maYen(c.cap, c.cur)}（株価ではなく決算からの推定）` : "");
    return { a: lines.filter(Boolean).join("\n"), html: (t.includes("peers") ? euTable(euPeers(c).near, c.id) : "") + more(`#co=${c.id}`, "会社ページを見る"), src, chips: [`${n}の買い手候補は？`, `${n}の買収先候補は？`] };
  }
  // 「欧州の建設会社で利益率が高いのは？」: 国・業種・事業で絞って並べる
  const secs = P.groups.length ? ["2050", "8050"] : P.sectors, biz = P.biz.filter(b => b !== "overseas" && EU.rows.some(c => c.biz.includes(b))), byBiz = !secs.length && biz.length;
  const rows = EU.rows.filter(c => c.revenue != null && (!cc.length || cc.includes(c.ctry)) && (secs.length ? secs.includes(c.sector) : !byBiz || c.biz.some(b => biz.includes(b))));
  const label = (cc.length ? cc.map(k => EU_CTRY[k] || CTRY_JA[k]).join("・") : "欧州") + "の" + (secs.length ? secs.map(s => P.U.sectors[s]).join("・") : byBiz ? biz.map(b => P.O.business_types[b]).join("・") : "上場企業"), md = f => median(rows.map(f)), known = P.met.map(m => EU_MET[m.key]).find(Boolean);
  if (P.met.length && !known && !deal) return { a: `**${label}**\n${P.met[0].label}は、欧州の会社についてはまだ集めていません。売上・利益率・ROE・売上の伸び・時価総額（推定）なら答えられます。`, html: "", src, chips: ["欧州の建設業で売上が大きい会社は？", "フランスで利益率が高い会社は？"] };
  const [ml, f, k] = known || EU_MET.size, y = c => k === "yen" ? toYen(f(c), c.cur) : f(c), low = !deal && P.low, min = k === "yen" ? 0 : 1e10;
  const top = rows.filter(c => f(c) != null && toYen(c.revenue, c.cur) >= min && (!deal || (c.ni > 0 && c.cap > 0))).sort((a, b) => low ? y(a) - y(b) : y(b) - y(a)).slice(0, 10);
  if (!top.length) return { a: `**${label}**\n当てはまる会社が見つかりませんでした。`, html: "", src };
  return { a: `**${label}（${rows.length.toLocaleString("ja-JP")}社）**\n${deal ? "黒字の" : ""}${ml}が${low ? (k === "yen" ? "小さい" : "低い") : k === "yen" ? "大きい" : "高い"}順では ${top.slice(0, 3).map(c => `${nm(c)}（${euFmt(c, f(c), k)}）`).join("、")} です。\n真ん中の会社は、利益率 ${pct(md(c => c.m))}・ROE ${pct(md(c => c.roe))}・売上の伸び ${signPct(md(c => c.g))}。`,
    html: euTable(top) + more("#ma", "買収先を条件で探す") + `<p class="qa-note">時価総額は株価ではなく決算からの推定です。${min ? "並べたのは年の売上が100億円以上の会社です。" : ""}ドイツなど、データに載っていない国があります。</p>`, src, chips: top.slice(0, 2).map(c => `${nm(c)}の買い手候補は？`) };
}
