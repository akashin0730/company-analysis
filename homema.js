"use strict";
// 入口（トップ画面）の M&A 部分 — 2社を選んでその場で試算 ＋ 買いやすくて元が取れる会社の地図 ＋ いま動いている買収。
// 計算は ma.js（loadMA, maDeal, maTargets, maPayback など）と同じ式。国は画面右上の共通の切り替え（MK）に従う。

const HOME_BUYER = { jp: "JP_1928", us: "US_LEN", tw: "TW_2317", eu: "EU_213800WFQ334R8UXUG83", all: "JP_1928" }; // 最初に出す買い手（積水ハウス / Lennar / 鴻海 / ヴァンシ）
const homeMA = { by: null, to: null, mine: false, prem: null, sec: "2050" }; // 画面を行き来しても選んだ会社を残す
const HM_SECS = ["2050", "3200", "3600", "3650", "5250", "6050", "6100"]; // すぐ押せる業種。ほかは選択欄から
const HM_YEARS = 40; // 地図の縦軸の端
const hmYears = y => y == null ? "取れない" : y > 99 ? "99年超" : y.toFixed(1) + "年";

async function renderHomeMA(dealEl, mapEl) {
  const mk = MK, ok = await loadMA();
  const alive = () => dealEl.isConnected && mk === MK;
  if (!ok || !alive()) return;
  const n = $("#home-n"); if (n) n.textContent = MA.rows.length.toLocaleString("ja-JP");
  const S = homeMA;
  if (!MA.byId[S.by] || !mkOn(MA.byId[S.by].market)) { S.by = MA.byId[HOME_BUYER[mk]] ? HOME_BUYER[mk] : MA.rows.filter(c => mkOn(c.market) && !c.fin).sort((a, b) => b.capY - a.capY)[0].id; S.to = null; S.mine = false; }
  let cands = [], seq = 0, held = 0;

  // 買い手が決まったら、候補（黒字・親会社なし・25年以内に元が取れる）を選び直す
  const load = async () => {
    const me = ++seq, b = MA.byId[S.by];
    const all = await maTargets(b.id);
    const good = all.filter(f => f.held < 0.5 && f.t.ni > 0 && !f.t.live && !f.t.parent && (f.t.takeover == null || f.t.takeover >= 35) && maBack(f.t) <= 25);
    const list = good.length >= 4 ? good : [...good, ...all.filter(f => !good.includes(f))];
    const to = MA.byId[S.to] && S.to !== S.by ? S.to : list[0]?.t.id ?? null;
    const h = to ? (await maHeld(to)).by[b.id] || 0 : 0;
    if (me !== seq || !alive()) return;
    cands = list; S.to = to; held = h; drawDealBox();
  };
  // 買い手を変えたら、自分で選んだ相手はそのまま、おすすめで入った相手は選び直す
  const setBuyer = id => { if (!S.mine || S.to === id) { S.to = null; S.mine = false; } S.by = id; S.prem = null; return load(); };
  const setTarget = id => { S.to = id; S.mine = true; S.prem = null; return load(); };

  const coBox = (c, label) => c ? `<p class="hm-role">${label}</p><a class="hm-nm" href="#ma=${c.id}"><i class="dot ${c.market}"></i>${esc(maName(c))}</a>` : `<p class="hm-role">${label}</p><p class="muted">候補が見つかりません。下の欄で会社を選んでください。</p>`;
  function drawDealBox() {
    const b = MA.byId[S.by], t = MA.byId[S.to];
    dealEl.innerHTML = `<section class="panel hm-deal" id="hm-deal"><div class="hm-two">
        <div class="hm-co">${coBox(b, "買い手")}<p class="hm-sub">${b.est ? "推定の値段" : "時価総額"} ${maYen(b.cap, b.cur)}${b.fin || b.cash == null ? "" : `<br>手元の現金 ${maYen(b.cash, b.cur)}`}</p><div id="hm-p1"></div></div>
        <div class="hm-arrow" aria-hidden="true"><i>→</i>買う</div>
        <div class="hm-co">${coBox(t, "相手")}${t ? `<p class="hm-sub">${t.est ? "推定の値段" : "時価総額"} ${maYen(t.cap, t.cur)}<br>${maUnlisted(t) ? "非上場" : t.est ? "決算からの推定" : t.takeover != null ? `買収されやすさ ${t.takeover}点` : `PBR ${t.pbr != null ? t.pbr.toFixed(2) + "倍" : "—"}`}</p>` : ""}<div id="hm-p2"></div></div></div>
      ${t ? `${maLive(t)}<label class="hm-sl"><span>${t.est ? "推定額" : "株価"}への上乗せ</span><input type="range" min="0" max="100" step="5" id="hm-prem"><output id="hm-po"></output></label>
      <div class="hm-kpi" id="hm-out" aria-live="polite"></div><p class="hm-v" id="hm-v"></p>` : ""}</section>
      ${cands.length > 1 ? `<div class="fcx-head"><h2>${esc(maName(b))}が買うなら、この会社も</h2><a class="btn-soft" href="#ma=${b.id}">もっと見る →</a></div>
      <div class="hm-cards">${cands.filter(f => f.t.id !== S.to).slice(0, 3).map(f => `<article class="hm-card"><h3><i class="dot ${f.t.market}"></i>${esc(maName(f.t))}${f.t.est ? ` <span class="tag">${maUnlisted(f.t) ? "非上場" : "推定"}</span>` : ""}</h3><div class="hm-nn"><div><span>払う金額</span><b>${bigYen(f.cost)}</b></div><div><span>元が取れるまで</span><b>${hmYears(maBack(f.t))}</b></div></div>
        <ul>${f.why.slice(0, 3).map(w => `<li>${esc(w)}</li>`).join("")}</ul><button type="button" class="btn-soft" data-to="${f.t.id}">この会社で試算</button></article>`).join("")}</div>` : ""}`;
    maPick($("#hm-p1", dealEl), { label: "買い手を変える", placeholder: "会社名か証券コード", onpick: c => setBuyer(c.id) });
    maPick($("#hm-p2", dealEl), { label: "相手を変える", placeholder: "会社名か証券コード", onpick: c => c.id !== S.by && setTarget(c.id) });
    $$("[data-to]", dealEl).forEach(x => x.onclick = () => choose(x.dataset.to));
    if (!t) return;
    const p = maDefaults(b, t); if (S.prem != null) p.prem = S.prem;
    const calc = () => {
      const d = maDeal(b, t, held, p), [ttl, lv, msg] = maVerdict(d, p), M = v => maYen(v, b.cur);
      const kp = (l, v, s) => `<div><span>${l}</span><b>${v}</b><em>${s}</em></div>`;
      $("#hm-po", dealEl).textContent = p.prem + "%";
      $("#hm-out", dealEl).innerHTML = kp("払う金額", M(d.price), held >= 0.005 ? `すでに持つ${pct(held)}を除いた残り` : `買い手の${b.est ? "推定額" : "時価総額"}の${(d.price / b.cap * 100).toFixed(d.price / b.cap < 0.1 ? 1 : 0)}%`)
        + kp("元が取れるまで", d.add > 0 ? hmYears(d.payback) : "—", t.fk ? "3年後までの利益予測を入れた計算" : "今の利益が続くとした計算")
        + kp("1株利益の変化", d.epsUp == null ? "—" : `<i class="${cls(d.epsUp)}">${signPct(d.epsUp)}</i>`, "買った効果が1年分そろったとき")
        + kp("新しい借入", d.debt > 0 ? M(d.debt) : "なし", d.debt > 0 ? (d.cashUse > 0 ? "残りは手元の現金で払う" : "全額を借りる場合") : "手元の現金だけで払える");
      $("#hm-v", dealEl).innerHTML = `<span class="qlvl ${lv}">${ttl}</span><span>${esc(msg)}</span><a href="#ma=${t.id}&by=${b.id}">条件を細かく動かす →</a>`;
    };
    const r = $("#hm-prem", dealEl); r.value = p.prem; r.oninput = () => { S.prem = p.prem = +r.value; calc(); };
    calc();
  }
  const choose = async id => { if (id === S.by) return location.hash = "ma=" + id; await setTarget(id); $("#hm-deal")?.scrollIntoView({ behavior: "smooth", block: "center" }); };

  // ---- 買収マップ。横は日本だけなら買収されやすさ、米国・台湾を含むときは大株主のデータが無いので PBR（右ほど割安）。値段が推定の会社（非上場・欧州）は入れない
  const jp = mk === "jp", XM = 5, O = MA.O;
  const drawMap = () => {
    if (mk === "eu") return euHomeMap(mapEl, S, HM_SECS, choose, drawMap); // 欧州は値段が推定で割安かどうかを比べられないので、地図の代わりに一覧
    const sec = S.sec, L = MA.rows.filter(c => mkOn(c.market) && (c.sec === sec || c.sub === sec) && c.ni > 0 && !c.parent && !c.live && c.capY >= 1e10 && (jp ? c.takeover != null : c.pbr != null))
      .map(c => ({ c, y: maBack(c), x: jp ? c.takeover : c.pbr })).filter(o => o.y != null).sort((a, b) => b.c.capY - a.c.capY);
    const X0 = 62, X1 = 734, Y0 = 26, Y1 = 440, mx = Math.max(1, ...L.map(o => o.c.capY));
    const sx = v => jp ? X0 + v / 100 * (X1 - X0) : X1 - Math.min(v, XM) / XM * (X1 - X0), sy = v => Y0 + Math.min(v, HM_YEARS) / HM_YEARS * (Y1 - Y0), rr = c => 4 + 28 * Math.sqrt(c.capY / mx);
    const goodX = o => jp ? o.x >= 50 : o.x <= 1.5, best = L.filter(o => goodX(o)).sort((a, b) => a.y - b.y).slice(0, 8), gx = sx(jp ? 50 : 1.5);
    let g = `<rect x="${gx}" y="${Y0}" width="${X1 - gx}" height="${sy(15) - Y0}" rx="10" class="hm-zone"/><text x="${X1 - 8}" y="${Y0 + 17}" text-anchor="end" class="hm-zt">狙い目</text>`;
    for (const v of jp ? [0, 25, 50, 75, 100] : [0, 1, 2, 3, 4, 5]) g += `<line class="ax" x1="${sx(v)}" x2="${sx(v)}" y1="${Y0}" y2="${Y1}"/><text class="axt" x="${sx(v)}" y="${Y1 + 18}" text-anchor="middle">${jp ? v + "点" : v + "倍" + (v === XM ? "〜" : "")}</text>`;
    for (let v = 0; v <= HM_YEARS; v += 10) g += `<line class="ax" x1="${X0}" x2="${X1}" y1="${sy(v)}" y2="${sy(v)}"/><text class="axt" x="${X0 - 8}" y="${sy(v) + 4}" text-anchor="end">${v}年${v === HM_YEARS ? "〜" : ""}</text>`;
    g += `<text class="axt" x="${X1}" y="${Y1 + 36}" text-anchor="end">${jp ? "買収されやすさ →" : "PBR（右ほど割安）→"}</text><text class="axt" x="${X0}" y="14">元が取れるまで（上ほど早い）</text>`;
    const boxes = [], hit = a => boxes.some(b => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]);
    const labels = [...best, ...L.slice(0, 8)].filter((o, i, a) => a.indexOf(o) === i).map(o => {
      const t = maName(o.c), w = [...t].reduce((s, ch) => s + (ch.charCodeAt(0) < 256 ? 7 : 12), 0), x = Math.max(X0 + w / 2, Math.min(X1 - w / 2, sx(o.x))), y = sy(o.y) - rr(o.c) - 3, bx = [x - w / 2, y - 12, x + w / 2, y + 2];
      if (y < Y0 + 10 || hit(bx)) return ""; boxes.push(bx); return `<text class="lb" x="${x}" y="${y}" text-anchor="middle">${esc(t)}</text>`; }).join("");
    const chips = HM_SECS.filter(s => O.sectors[s]);
    mapEl.innerHTML = `<div class="hm-mapg"><section class="panel"><h2>買いやすくて、元が取れる会社を探す</h2>
        <p class="muted small">${maPlace()}の${esc(O.sectors[sec] || O.subs[sec])} ${L.length.toLocaleString("ja-JP")}社（黒字・${jp ? "親会社なし・" : ""}時価総額100億円以上）。丸の大きさ＝時価総額。押すと上の試算の相手になります</p>
        <div class="chips hm-secs">${chips.map(s => `<button type="button" class="chip" data-s="${s}" aria-pressed="${s === sec}">${esc(O.sectors[s])}</button>`).join("")}
          <select aria-label="ほかの業種" id="hm-sec"><option value="">ほかの業種</option><optgroup label="建設を細かく">${Object.entries(O.subs).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</optgroup><optgroup label="東証33業種">${Object.entries(O.sectors).filter(([k]) => !chips.includes(k)).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</optgroup></select></div>
        ${L.length ? `<svg class="hm-map" viewBox="0 0 760 484" role="img" aria-label="買収マップ: 横は${jp ? "買収されやすさ" : "PBR"}、縦は元が取れるまでの年数">${g}${L.map(o => `<a href="#ma=${o.c.id}" data-to="${o.c.id}"><circle cx="${sx(o.x).toFixed(1)}" cy="${sy(o.y).toFixed(1)}" r="${rr(o.c).toFixed(1)}" fill="var(--${o.c.market}-soft)" stroke="var(--${o.c.market})"><title>${esc(maName(o.c))}: ${hmYears(o.y)}・${jp ? o.x + "点" : "PBR " + o.x.toFixed(2) + "倍"}・買う金額 ${bigYen(o.c.capY * (1 + MA_PREM))}</title></circle></a>`).join("")}${labels}</svg>` : `<p>当てはまる会社がありません。ほかの業種を選んでください。</p>`}</section>
      <section class="panel"><h2 class="fcx-h">狙い目の会社</h2><p class="muted small">${jp ? "買収されやすさ50点以上" : "PBR1.5倍以下"}で、元が取れるのが早い順</p>${best.length ? `<ol class="hm-rank">${best.map((o, i) => `<li><span class="n">${i + 1}</span><a href="#ma=${o.c.id}" data-to="${o.c.id}">${esc(maName(o.c))}</a><b>${hmYears(o.y)}</b><small>買う金額 ${bigYen(o.c.capY * (1 + MA_PREM))}・${jp ? o.x + "点" : "PBR " + o.x.toFixed(2) + "倍"}</small></li>`).join("")}</ol>` : `<p class="muted">この業種には見つかりませんでした。</p>`}<a class="fcx-more" href="#ma">条件を細かく決めて探す →</a></section></div>
      ${hmLive()}
      <p class="note">元が取れるまでの年数は、株価に3割上乗せして全株を買い、相手の純利益が未来予測どおりに動くとした目安です（4年目からは3年後の利益が続く計算。予測の無い会社は今の利益のまま）。</p>${maNote()}`;
    $$(".hm-secs [data-s]", mapEl).forEach(b => b.onclick = () => { S.sec = b.dataset.s; drawMap(); });
    const sl = $("#hm-sec", mapEl); sl.value = chips.includes(sec) ? "" : sec; sl.onchange = () => { if (sl.value) { S.sec = sl.value; drawMap(); } };
    $$("[data-to]", mapEl).forEach(a => a.onclick = e => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); choose(a.dataset.to); });
  };
  drawMap();
  await load();
}
function hmLive() {
  const today = new Date().toISOString().slice(0, 10), L = MA_CASES.cases.filter(c => c.live && c.live >= today);
  const co = (id, n) => MA.byId[id] ? `<a href="#ma=${id}">${esc(n)}</a>` : esc(n);
  return L.length ? `<section class="panel"><div class="panel-head"><h2>いま動いている買収</h2><a href="#ma=cases">過去の実例も見る →</a></div><div class="hm-live">${L.map(c => `<div><b>${co(c.buyer_id, c.buyer)} → ${co(c.target_id, c.target)}</b><p>${esc(c.deal)}</p><p class="muted small">${esc(c.status)}・${c.live.replace(/-/g, "/")}まで　<a href="${esc(c.url)}" target="_blank" rel="noopener">出典: ${esc(c.src)}</a></p></div>`).join("")}</div></section>` : "";
}
