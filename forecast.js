// 未来予測 — scripts/forecast_fit.py が過去の決算から作った式と、全社ぶんの予測（data/forecast/）を見せる。
// ・会社ページの「未来予測」タブ: 1〜3年後の売上・利益・純利益・1株利益・配当と、外れうる幅。前提を動かして試せる
// ・#fc: 来期・3年後に伸びそうな会社と業界の一覧
// ・質問欄: 「〜の3年後の売上は？」「来年伸びそうな業界は？」のような問い（ask.js から ansForecast を呼ぶ）
// 予測は決まった式による目安で、会社の業績予想（決算短信のガイダンス）ではない。

const FC = { all: null, sec: {}, model: null };
const loadFcAll = async () => FC.all ??= await getJSON("data/forecast/all.json");
const loadFcModel = async () => FC.model ??= await getJSON("data/forecast/model.json");
const loadFcSec = async s => FC.sec[s] ??= await getJSON(`data/forecast/s/${s}.json`);
const FC_COLS = ["id", "name", "market", "sector", "currency", "revenue", "g1", "g2", "g3", "m1", "m3", "m0", "ytd", "fy_end"];
const fcObj = r => Object.fromEntries(FC_COLS.map((k, i) => [k, r[i]]));
// 予測を問う言葉（「今後の方針」は会社の方針の質問なので、ここには入れない）
const FC_WORDS = /未来|将来|予測|予想|見通し|見込|来期|来年|再来年|翌期|[0-9０-９一二三四五十]+年後|数年後|先行き|伸びそう|成長しそう|増えそう|減りそう|落ちそう|悪化しそう|これから(?:伸び|成長|どう)|どうなる|どうなりそう/;
const fcLowWords = /減りそう|落ちそう|悪化しそう|危ない|苦しくなりそう|縮みそう|下がりそう/;

// 期の名前: 直近の決算期から h 年後
const fcFy = (fy, h) => { const d = new Date(fy); return `${d.getFullYear() + h}年${d.getMonth() + 1}月期`; };
const ex = x => x == null ? null : Math.exp(x) - 1;
const cagr = (g, h) => g == null ? null : Math.pow(g, 1 / h) - 1;
const profName = R => R.pk === "pt" ? "税引前利益" : "営業利益";

// 予測の数字を組み立てる。over: { g: 年あたりの売上の伸び, m: 利益率 } を渡すとその前提で計算し直す
function fcPath(R, over = {}) {
  const out = [];
  for (let h = 1; h <= 3; h++) {
    const base = R.r0 * R.g[h - 1];
    const rev = over.g != null ? R.r0 * Math.pow(1 + over.g, h) : base, k = rev / base;
    const m = over.m != null ? over.m : R.m[h - 1];
    const lo = R.r0 * R.lo[h - 1] * k, hi = R.r0 * R.hi[h - 1] * k;
    const prof = m == null ? null : rev * m;
    // 利益の幅: 売上の幅と利益率の幅を合わせる（両方の端が同時に来るとは限らないので、二乗和でまとめる）
    let plo = null, phi = null;
    if (prof != null && prof > 0 && R.mlo?.length) {
      const dm = (R.m[h - 1] - R.mlo[h - 1]) / Math.max(0.005, Math.abs(m)), um = (R.mhi[h - 1] - R.m[h - 1]) / Math.max(0.005, Math.abs(m));
      const dr = 1 - lo / rev, ur = hi / rev - 1;
      plo = prof * (1 - Math.min(1.5, Math.hypot(dr, dm))); phi = prof * (1 + Math.hypot(ur, um));
    }
    const ni = prof != null && R.nir != null ? (prof > 0 ? prof * R.nir : prof) : null;
    const eps = ni != null && R.sh ? ni / R.sh : null;
    const dps = eps != null && eps > 0 && R.po != null ? eps * R.po : null;
    out.push({ h, fy: fcFy(R.fy, h), rev, lo, hi, m, prof, plo, phi, ni, eps, dps });
  }
  return out;
}
const fcMoney = (v, cur) => v == null || !isFinite(v) ? "—" : moneyU(v, cur);
const fcPer = (v, cur) => v == null || !isFinite(v) ? "—" : cur === "JPY" ? Math.round(v).toLocaleString("ja-JP") + "円" : (cur === "USD" || !cur ? "$" : "") + v.toFixed(2) + (cur && cur !== "USD" ? " " + cur : "");

// 予測の手がかり（なぜこの数字か）を文で
function fcWhy(R) {
  const [g1, c3, sg, vol, m0, m5] = R.x, out = [];
  if (R.y) {
    const mo = Math.round(R.y[1] * 12);
    out.push({ t: `今期の${mo}か月の決算`, d: `売上は前年同期比 ${signPct(ex(R.y[0]))}${R.y[2] != null ? (Math.abs(R.y[2]) < 0.0005 ? "、利益率は前年同期とほぼ同じ" : `、利益率は前年同期より ${(R.y[2] > 0 ? "+" : "") + (R.y[2] * 100).toFixed(1)}ポイント`) : ""}。いちばん効く手がかりです（期中の数字があると、1年後の売上の外れは半分ほどになります）。` });
  }
  out.push({ t: "前期の伸び", d: `売上 ${signPct(ex(g1))}` + (c3 != null ? `。3年平均は年 ${signPct(ex(c3))}` : "") + "。伸びは長くは続きにくく、式は半分以上を割り引きます。" });
  if (sg != null) out.push({ t: "同じ国・業種の伸び", d: `中央値 ${signPct(ex(sg))}。業界の流れに少し引き寄せます。` });
  if (m0 != null) out.push({ t: `${profName(R)}率`, d: `直近 ${pct(m0)}${m5 != null ? `、5年平均 ${pct(m5)}` : ""}。利益率は「直近のまま」が最もよく当たるので、大きくは動かしません。` });
  if (vol != null) out.push({ t: "売上のぶれ", d: `過去の伸びの標準偏差 ${pct(vol)}。${vol > 0.15 ? "ぶれが大きい会社なので、幅も広くなります。" : vol < 0.05 ? "安定した会社なので、幅は狭めです。" : ""}` });
  return out;
}

// 1行の要約
function fcLead(R, P, name) {
  const p1 = P[0], p3 = P[2], cur = R.c;
  const s1 = `${p1.fy}の売上は ${fcMoney(p1.rev, cur)} 前後（${signPct(p1.rev / R.r0 - 1)}）`;
  const s3 = `${p3.fy}には ${fcMoney(p3.rev, cur)}（年 ${signPct(cagr(p3.rev / R.r0, 3))}）`;
  const pr = p1.prof != null && R.p0 != null ? `。${profName(R)}は ${fcMoney(p1.prof, cur)}（${signPct(R.p0 > 0 ? p1.prof / R.p0 - 1 : null)}）` : "";
  return `${name ? name + "の" : ""}${s1}、${s3}の見込み${pr}。`;
}

// ---------------------------------------------------------------- 会社ページの「未来予測」タブ
const fcState = {};
async function fcRow(id) {
  const A = await loadFcAll(); if (!A) return null;
  const r = A.rows.find(x => x[0] === id); if (!r) return null;
  const S = await loadFcSec(r[3]);
  return S?.rows.find(x => x.id === id) || null;
}
// 特徴カード（重点38社）の戦略・方針から、会社自身が掲げる数字（中期経営計画の目標・業績予想）を拾う
const fcTargets = ins => [...(ins?.strategy?.points || []), ...(ins?.facts || []).map(f => ({ title: f.label, detail: `${f.value}${f.note ? "（" + f.note + "）" : ""}` }))]
  .filter(p => /目標|予想|計画|見通し|ガイダンス/.test(p.title + p.detail) && /[0-9０-９]/.test(p.detail)).slice(0, 4);
async function drawForecast(body, v, id, ins) {
  body.innerHTML = '<p class="muted">予測を読み込み中…</p>';
  const [R, M] = await Promise.all([fcRow(id), loadFcModel()]);
  if (coState.tab !== "fc" || !body.isConnected) return; // 読み込みの間にタブやページが変わった
  if (!R) { body.innerHTML = `<h2>未来予測</h2><p class="muted">この会社は、予測に使える通期の決算が3期分そろっていないため、まだ予測できません。</p>`; return; }
  const cur = R.c, st = fcState[id] ||= {};
  const P0 = fcPath(R);
  const g0 = cagr(R.g[2], 3), m0 = R.m[2];
  const draw = () => {
    clearCharts();
    const P = fcPath(R, st);
    const bt = R.bt || [], hit = bt.filter(b => b[4] >= b[2] && b[4] <= b[3]).length;
    const BT = M?.backtest || {};
    body.innerHTML = `<h2>未来予測</h2>
      <p class="fc-lead">${esc(fcLead(R, P))}</p>
      <div class="facts fc-facts">${P.map(p => `<div><span>${esc(p.fy)}の売上</span><b>${fcMoney(p.rev, cur)}</b><em>幅 ${fcMoney(p.lo, cur)}〜${fcMoney(p.hi, cur)}</em></div>`).join("")}</div>
      <div class="chart-box fc-chart"><canvas id="fc-c1"></canvas></div>
      <div class="tbl-wrap"><table class="fc-tbl"><thead><tr><th class="l">期</th><th>売上</th><th>${profName(R)}</th><th>利益率</th><th>純利益</th><th>1株利益</th><th>1株配当</th></tr></thead><tbody>
        <tr class="muted"><td class="l">${esc(fcFy(R.fy, 0))}（実績）</td><td>${fcMoney(R.r0, cur)}</td><td>${fcMoney(R.p0, cur)}</td><td>${pct(R.x[4])}</td><td>${fcMoney(R.ni0, cur)}</td><td>${fcPer(R.eps0, cur)}</td><td>${fcPer(R.dps0, cur)}</td></tr>
        ${P.map(p => `<tr><td class="l">${esc(p.fy)}</td><td>${fcMoney(p.rev, cur)}<small class="orig">${signPct(p.rev / R.r0 - 1)}</small></td>
          <td>${fcMoney(p.prof, cur)}${p.plo != null ? `<small class="orig">${fcMoney(p.plo, cur)}〜${fcMoney(p.phi, cur)}</small>` : ""}</td><td>${pct(p.m)}</td>
          <td>${fcMoney(p.ni, cur)}</td><td>${fcPer(p.eps, cur)}</td><td>${fcPer(p.dps, cur)}</td></tr>`).join("")}
      </tbody></table></div>
      <div class="fc-try">
        <h3>前提を動かしてみる</h3>
        <label><span>売上の伸び（年）</span><input type="range" id="fc-g" min="-15" max="25" step="0.5" value="${((st.g ?? g0) * 100).toFixed(1)}"><b id="fc-gv">${signPct(st.g ?? g0)}</b></label>
        ${m0 != null ? `<label><span>${profName(R)}率</span><input type="range" id="fc-m" min="${Math.min(-10, Math.floor(m0 * 100) - 5)}" max="${Math.max(30, Math.ceil(m0 * 100) + 10)}" step="0.5" value="${((st.m ?? m0) * 100).toFixed(1)}"><b id="fc-mv">${pct(st.m ?? m0)}</b></label>` : ""}
        <p class="small"><button type="button" class="chip" id="fc-reset"${st.g == null && st.m == null ? " disabled" : ""}>式の予測に戻す</button>
          <a class="btn-soft" href="#sim=${esc(id)}">買収・売却などの打ち手を足すなら、シナリオで試す →</a></p>
      </div>
      ${fcTargets(ins).length ? `<h3>会社自身が掲げている数字</h3><ul class="points">${fcTargets(ins).map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail)}</span></li>`).join("")}</ul>
        <p class="note">${esc(ins.doc_desc || "開示資料")}から読み取った特徴カードより。上の予測は決算の数字だけから作っているので、会社の計画と比べて見てください。</p>` : ""}
      <h3>なぜこの予測？</h3>
      <ul class="points">${fcWhy(R).map(w => `<li><b>${esc(w.t)}</b><span>${esc(w.d)}</span></li>`).join("")}</ul>
      ${bt.length ? `<h3>この会社で、過去に1年後を当てていたら</h3>
        <p class="small">同じ式で各期の1年後の売上を当てた結果です。${bt.length}回のうち${hit}回が幅の中に入りました（期中の数字は使っていません）。</p>
        <div class="chart-box fc-chart sm"><canvas id="fc-c2"></canvas></div>` : ""}
      <p class="note">日米 約${(M?.companies || 7700).toLocaleString("ja-JP")}社の過去の決算から作った決まった式による目安で、会社の業績予想ではありません。幅は「10回に8回ほど収まる」ように作った範囲です。
        ${BT.rev1 ? `2024年以降の実績で答え合わせすると、1年後の売上の外れ（中央値）は ${pct(BT.rev1.mae)}（「去年と同じ伸びが続く」なら ${pct(BT.rev1.naive)}）${BT.rev1y ? `、今期の期中決算があると ${pct(BT.rev1y.mae)}` : ""}。3年後は ${pct(BT.rev3?.mae)}（同 ${pct(BT.rev3?.naive)}）。` : ""}
        買収・売却・新製品・為替の急な動きなど、決算の数字に出ていないことは入っていません。投資の判断には使わないでください。</p>`;
    // 売上の実績と予測（幅つき）
    if (window.Chart) {
      const A = (v.annual || []).filter(r => r.revenue != null).slice(-6);
      const labels = [...A.map(r => ym(r.end)), ...P.map(p => p.fy.replace(/年(\d+)月期/, (_, m) => "-" + String(m).padStart(2, "0")))];
      const sc = x => x == null ? null : Math.round(x / scale(cur));
      const n = A.length, pad = k => Array(k).fill(null);
      const last = sc(A.at(-1)?.revenue ?? R.r0);
      const ds = [
        { label: "幅（下）", data: [...pad(n - 1), last, ...P.map(p => sc(p.lo))], borderWidth: 0, pointRadius: 0, fill: false, order: 9 },
        { label: "幅", data: [...pad(n - 1), last, ...P.map(p => sc(p.hi))], borderWidth: 0, pointRadius: 0, fill: "-1", backgroundColor: css("--accent-soft"), order: 9 },
        { label: "売上（実績）", data: [...A.map(r => sc(r.revenue)), ...pad(3)], borderColor: css("--s1"), backgroundColor: css("--s1"), borderWidth: 2.5, pointRadius: 3 },
        { label: "売上（予測）", data: [...pad(n - 1), last, ...P.map(p => sc(p.rev))], borderColor: css("--s1"), backgroundColor: css("--s1"), borderDash: [6, 5], borderWidth: 2.5, pointRadius: 3 },
      ];
      if (P[0].prof != null) {
        const pk = R.pk === "pt" ? "pretax_income" : "operating_income";
        ds.push({ label: `${profName(R)}（実績）`, data: [...A.map(r => sc(r[pk])), ...pad(3)], borderColor: css("--s2"), backgroundColor: css("--s2"), borderWidth: 2, pointRadius: 2, yAxisID: "y2" });
        ds.push({ label: `${profName(R)}（予測）`, data: [...pad(n - 1), sc(A.at(-1)?.[pk] ?? R.p0), ...P.map(p => sc(p.prof))], borderColor: css("--s2"), backgroundColor: css("--s2"), borderDash: [6, 5], borderWidth: 2, pointRadius: 2, yAxisID: "y2" });
      }
      const o = baseOptions(x => x.toLocaleString("ja-JP"));
      o.scales.y2 = { position: "right", ticks: { color: css("--text-2"), callback: x => x.toLocaleString("ja-JP") }, grid: { display: false } };
      o.scales.y.title = { display: true, text: `売上（${unitName(cur)}）`, color: css("--text-2") };
      o.scales.y2.title = { display: true, text: `${profName(R)}（${unitName(cur)}）`, color: css("--text-2") };
      o.plugins.legend.labels.filter = it => !it.text.startsWith("幅（");
      o.plugins.tooltip = { filter: it => !it.dataset.label.startsWith("幅"), callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toLocaleString("ja-JP")}` } };
      charts.push(new Chart($("#fc-c1"), { type: "line", data: { labels, datasets: ds }, options: o }));
      if (bt.length) {
        const o2 = baseOptions(x => x.toLocaleString("ja-JP"));
        o2.plugins.legend.labels.filter = it => !it.text.startsWith("幅（");
        o2.plugins.tooltip = { filter: it => !it.dataset.label.startsWith("幅"), callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toLocaleString("ja-JP")}` } };
        charts.push(new Chart($("#fc-c2"), { type: "line", data: { labels: bt.map(b => b[0]), datasets: [
          { label: "幅（下）", data: bt.map(b => sc(b[2])), borderWidth: 0, pointRadius: 0, fill: false, order: 9 },
          { label: "幅", data: bt.map(b => sc(b[3])), borderWidth: 0, pointRadius: 0, fill: "-1", backgroundColor: css("--accent-soft"), order: 9 },
          { label: "その時の予測", data: bt.map(b => sc(b[1])), borderColor: css("--s1"), backgroundColor: css("--s1"), borderDash: [6, 5], borderWidth: 2, pointRadius: 3 },
          { label: "実績", data: bt.map(b => sc(b[4])), borderColor: css("--text"), backgroundColor: css("--text"), borderWidth: 2, pointRadius: 3 },
        ] }, options: o2 }));
      }
    }
    const g = $("#fc-g"), m = $("#fc-m");
    g.oninput = () => { st.g = +g.value / 100; $("#fc-gv").textContent = signPct(st.g); };
    g.onchange = draw;
    if (m) { m.oninput = () => { st.m = +m.value / 100; $("#fc-mv").textContent = pct(st.m); }; m.onchange = draw; }
    $("#fc-reset").onclick = () => { delete st.g; delete st.m; draw(); };
  };
  draw();
}

// ---------------------------------------------------------------- #fc 伸びそうな会社・業界
const fcPage = { market: "all", sector: "all", size: 1e11, sort: "g1", dir: -1, shown: 30 };
const FC_SORT = { g1: "来期の売上の伸び", g3: "3年後までの売上の伸び（年）", p3: "3年後の利益の伸び" };
const fcVal = (c, k) => k === "g1" ? c.g1 - 1 : k === "g3" ? cagr(c.g3, 3) : c.m0 > 0.005 && c.m3 != null ? (c.g3 * c.m3) / c.m0 - 1 : null;
async function fcRows(U) {
  const A = await loadFcAll(); if (!A) return [];
  return A.rows.map(fcObj).map(c => ({ ...c, ry: toYen(c.revenue, c.currency) })).filter(c => U.sectors[c.sector]);
}
async function renderForecast(q) {
  clearCharts();
  document.title = "未来予測 | サクッと企業未来予測";
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const p = new URLSearchParams(q || "");
  if (p.get("s")) fcPage.sector = p.get("s");
  if (p.get("m")) fcPage.market = p.get("m");
  if (p.get("k") && FC_SORT[p.get("k")]) fcPage.sort = p.get("k");
  if (p.get("d")) fcPage.dir = +p.get("d") || -1;
  const [U, M] = await Promise.all([loadUni(), loadFcModel()]);
  if (!U) { $("#app").innerHTML = '<p>データがまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  const all = await fcRows(U);
  if (!all.length) { $("#app").innerHTML = '<p>予測のデータがまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  const BT = M?.backtest || {};
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 未来予測</span></nav>
    <section class="panel">
      <div class="panel-head"><div><h2>これから伸びそうなのは？</h2>
        <p class="muted">日米 ${all.length.toLocaleString("ja-JP")}社の1〜3年後の売上と利益を、過去の決算から作った式で予測しました。今期の期中決算が出ている会社（${all.filter(c => c.ytd).length.toLocaleString("ja-JP")}社）は、それを最も重く見ています。</p></div></div>
      <div class="fc-ctl">
        <div class="seg" id="fc-mk" role="group" aria-label="国">${[["all", "日米"], ["jp", "日本"], ["us", "米国"]].map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === fcPage.market}">${l}</button>`).join("")}</div>
        <label class="sr" for="fc-sec">業種</label>
        <select id="fc-sec"><option value="all">全業種</option>${Object.entries(U.sectors).map(([k, l]) => `<option value="${k}"${fcPage.sector === k ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        <label class="sr" for="fc-size">規模</label>
        <select id="fc-size">${[[1e10, "売上100億円以上"], [1e11, "売上1,000億円以上"], [1e12, "売上1兆円以上"], [0, "すべての規模"]].map(([v, l]) => `<option value="${v}"${fcPage.size === v ? " selected" : ""}>${l}</option>`).join("")}</select>
      </div>
      <h3>業界の見通し（売上の伸びの中央値）</h3>
      <div id="fc-sectors"></div>
      <div class="fc-head"><h3 id="fc-title"></h3>
        <div class="chips">${Object.entries(FC_SORT).map(([k, l]) => `<button type="button" class="chip" data-k="${k}" aria-pressed="${fcPage.sort === k}">${l}</button>`).join("")}
          <button type="button" class="chip warm" id="fc-dir" aria-pressed="${fcPage.dir > 0}">減りそうな順</button></div></div>
      <div id="fc-list"></div>
      <p class="note">決まった式による目安で、会社の業績予想ではありません。${BT.rev1 ? `2024年以降の実績での答え合わせ: 1年後の売上の外れ（中央値）${pct(BT.rev1.mae)}（「去年と同じ伸び」なら ${pct(BT.rev1.naive)}）${BT.rev1y ? `、期中決算がある会社は ${pct(BT.rev1y.mae)}` : ""}。` : ""}金額は円にそろえています（為替 ${esc(FX_AS_OF)}）。売上の小さい会社は数字が跳ねやすいので、規模で絞っています。</p>
    </section>`;
  const drawList = () => {
    const rows = all.filter(c => (fcPage.market === "all" || c.market === fcPage.market) && (fcPage.sector === "all" || c.sector === fcPage.sector) && (c.ry ?? 0) >= fcPage.size);
    // 業界ごとの中央値
    const secs = Object.entries(U.sectors).map(([k, l]) => {
      const rs = all.filter(c => c.sector === k && (fcPage.market === "all" || c.market === fcPage.market) && (c.ry ?? 0) >= Math.min(fcPage.size, 1e10));
      return { k, l, n: rs.length, g1: median(rs.map(c => c.g1 - 1)), g3: median(rs.map(c => cagr(c.g3, 3))) };
    }).filter(s => s.n >= 5).sort((a, b) => b.g1 - a.g1);
    const gmax = Math.max(0.01, ...secs.map(s => Math.abs(s.g1)), ...secs.map(s => Math.abs(s.g3 ?? 0)));
    $("#fc-sectors").innerHTML = `<div class="fc-secs">${secs.map(s => `<button type="button" class="fc-sec${fcPage.sector === s.k ? " me" : ""}" data-s="${s.k}">
      <span>${esc(s.l)} <small class="muted">${s.n}社</small></span>
      <span class="fc-bar" title="来期 ${signPct(s.g1)}"><i class="${s.g1 < 0 ? "neg" : ""}" style="width:${Math.abs(s.g1) / gmax * 50}%;${s.g1 < 0 ? `right:50%` : `left:50%`}"></i></span>
      <b class="${cls(s.g1)}">${signPct(s.g1)}</b><b class="muted">${signPct(s.g3)}</b></button>`).join("")}</div>
      <p class="note">左の数字は来期の売上の伸び、右は3年後までの年あたりの伸び（どちらも業界の会社の中央値）。押すとその業界の会社に絞ります${fcPage.sector !== "all" ? `（<a href="#" id="fc-secall">全業種に戻す</a>）` : ""}。</p>`;
    $$("[data-s]").forEach(b => b.onclick = () => { fcPage.sector = fcPage.sector === b.dataset.s ? "all" : b.dataset.s; $("#fc-sec").value = fcPage.sector; fcPage.shown = 30; drawList(); });
    $("#fc-secall")?.addEventListener("click", e => { e.preventDefault(); fcPage.sector = "all"; $("#fc-sec").value = "all"; drawList(); });
    const k = fcPage.sort, list = rows.filter(c => fcVal(c, k) != null).sort((a, b) => fcPage.dir * (fcVal(a, k) - fcVal(b, k)));
    $("#fc-title").textContent = `${fcPage.sector === "all" ? "" : U.sectors[fcPage.sector] + "で"}${FC_SORT[k]}が${fcPage.dir < 0 ? "大きい" : "小さい"}会社（${list.length.toLocaleString("ja-JP")}社から）`;
    $("#fc-list").innerHTML = list.length ? `<div class="tbl-wrap"><table class="fc-tbl"><thead><tr><th class="l">会社</th><th class="l">業種</th><th>直近の売上</th><th>来期</th><th>3年後（年）</th><th>利益率 直近→3年後</th><th>3年後の利益</th></tr></thead><tbody>
      ${list.slice(0, fcPage.shown).map(c => `<tr><td class="l"><a href="#co=${c.id}&t=fc"><i class="dot ${c.market}"></i>${esc(short(c.name))}</a>${c.ytd ? ' <small class="muted" title="今期の期中決算を使った予測">期中あり</small>' : ""}</td>
        <td class="l small">${esc(U.sectors[c.sector] || "")}</td><td>${moneyCell(c.revenue, c.currency, "JPY")}</td>
        <td class="${cls(c.g1 - 1)}">${signPct(c.g1 - 1)}</td><td class="${cls(cagr(c.g3, 3))}">${signPct(cagr(c.g3, 3))}</td>
        <td>${pct(c.m0)} → ${pct(c.m3)}</td><td class="${cls(fcVal(c, "p3"))}">${signPct(fcVal(c, "p3"))}</td></tr>`).join("")}</tbody></table></div>
      ${list.length > fcPage.shown ? `<p><button type="button" class="chip" id="fc-more">もっと見る</button></p>` : ""}` : '<p class="muted">条件に合う会社がありません。</p>';
    $("#fc-more")?.addEventListener("click", () => { fcPage.shown += 50; drawList(); });
  };
  $$("#fc-mk button").forEach(b => b.onclick = () => { fcPage.market = b.dataset.v; $$("#fc-mk button").forEach(x => x.setAttribute("aria-pressed", x === b)); drawList(); });
  $("#fc-sec").onchange = e => { fcPage.sector = e.target.value; fcPage.shown = 30; drawList(); };
  $("#fc-size").onchange = e => { fcPage.size = +e.target.value; drawList(); };
  $$("[data-k]").forEach(b => b.onclick = () => { fcPage.sort = b.dataset.k; $$("[data-k]").forEach(x => x.setAttribute("aria-pressed", x === b)); drawList(); });
  $("#fc-dir").onclick = () => { fcPage.dir *= -1; $("#fc-dir").setAttribute("aria-pressed", fcPage.dir > 0); drawList(); };
  drawList();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 質問欄
// q: 質問、P: parseQuestion の結果、scopes: 業種の指定、base: ページの文脈
async function ansForecast(q, P, scopes, base) {
  const t = qn(q);
  const id = P.cos.length === 1 ? P.cos[0] : !P.cos.length && !scopes.length && base.co && !/業界|業種|会社|企業|どこ/.test(t) ? base.co : null;
  if (id) {
    const [R, M] = await Promise.all([fcRow(id), loadFcModel()]);
    const [c] = await rowsOf([id]);
    const name = c ? nm(c) : R?.n || "この会社";
    if (!R) return { a: `${name}は、予測に使える通期の決算が3期分そろっていないため、まだ予測できません。` };
    const P3 = fcPath(R), cur = R.c, BT = M?.backtest || {};
    const yrs = +((t.match(/([0-9])年後/) || [])[1] || 0);
    const focus = yrs >= 2 ? P3[Math.min(3, yrs) - 1] : null;
    const lines = [`**${name}の未来予測（決まった式による目安）**`, fcLead(R, P3, ""),
      ...(focus ? [`${yrs}年後（${focus.fy}）は 売上 ${fcMoney(focus.rev, cur)}（幅 ${fcMoney(focus.lo, cur)}〜${fcMoney(focus.hi, cur)}）${focus.prof != null ? `、${profName(R)} ${fcMoney(focus.prof, cur)}` : ""}${focus.eps != null ? `、1株利益 ${fcPer(focus.eps, cur)}` : ""}${focus.dps != null ? `、配当 ${fcPer(focus.dps, cur)}` : ""}。`] : []),
      ...(yrs > 3 ? ["3年より先は外れが大きくなるので、3年後までを出しています。"] : []),
      "手がかり:", ...fcWhy(R).slice(0, 3).map(w => `- **${w.t}**: ${w.d}`),
      BT.rev1 ? `この式の当たり具合: 1年後の売上の外れは中央値で ${pct(R.y && BT.rev1y ? BT.rev1y.mae : BT.rev1.mae)}、3年後は ${pct(BT.rev3?.mae)}。会社の業績予想ではありません。` : ""];
    const html = qaTable(P3, [{ h: "期", l: 1, v: p => esc(p.fy) }, { h: "売上", v: p => fcMoney(p.rev, cur) }, { h: "幅", v: p => `${fcMoney(p.lo, cur)}〜${fcMoney(p.hi, cur)}` },
      { h: profName(R), v: p => fcMoney(p.prof, cur) }, { h: "1株配当", v: p => fcPer(p.dps, cur) }]) +
      more(`#co=${id}&t=fc`, `${name}の未来予測をグラフで見る（前提も動かせます）`);
    return { a: lines.filter(Boolean).join("\n"), html, chips: [`${name}と同じ業界で伸びそうな会社は？`, "来年伸びそうな業界は？"] };
  }
  // 業界・全体: 伸びそうな会社／業界
  const [U, A] = await Promise.all([loadUni(), loadFcAll()]);
  if (!U || !A) return null;
  let rows = (await fcRows(U));
  const mks = P.markets.length ? P.markets : ["jp", "us"];
  let label = "日米の全業種";
  const ctxCo = P.cos.length > 1 ? null : base.co && /同じ業界|同業/.test(t) ? base.co : P.cos[0];
  if (scopes.length && scopes[0].kind !== "all") {
    const sc = scopes[0], ids = new Set((await scopeRows(sc, P)).map(c => c.id));
    rows = rows.filter(c => ids.has(c.id)); label = scopeLabel(sc, P);
  } else if (ctxCo && /同じ業界|同業/.test(t)) {
    const me = rows.find(c => c.id === ctxCo);
    if (me) { rows = rows.filter(c => c.sector === me.sector && c.market === me.market); label = `${mkt(me.market)}の${U.sectors[me.sector]}`; }
  }
  rows = rows.filter(c => mks.includes(c.market));
  if (P.markets.length === 1 && !label.startsWith(mkt(P.markets[0]))) label = `${mkt(P.markets[0])}の${label}`;
  const low = fcLowWords.test(t) || P.low, long = /[2-9２-９二三四五]年後|数年後|将来|中長期|長い目/.test(t);
  const k = /利益/.test(t) ? "p3" : long ? "g3" : "g1", dir = low ? 1 : -1;
  const href = `#fc=k=${k}&d=${dir}${scopes.length === 1 && scopes[0].kind === "sector" ? `&s=${scopes[0].id}` : ""}${P.markets.length === 1 ? `&m=${P.markets[0]}` : ""}`;
  // どの業界が伸びそう？
  if (/業界|業種/.test(t) && !(scopes.length && scopes[0].kind !== "all")) {
    const secs = Object.entries(U.sectors).map(([s, l]) => {
      const rs = rows.filter(c => c.sector === s && (c.ry ?? 0) >= 1e10);
      return { s, l, n: rs.length, g1: median(rs.map(c => c.g1 - 1)), g3: median(rs.map(c => cagr(c.g3, 3))) };
    }).filter(s => s.n >= 5).sort((a, b) => dir * ((k === "g1" ? a.g1 : a.g3) - (k === "g1" ? b.g1 : b.g3)));
    const top = secs.slice(0, 5);
    return { a: [`**${label.replace("日米の全業種", "日米")}で、${low ? "売上が伸び悩みそう" : "これから伸びそう"}な業界（予測の中央値）**`,
      ...top.map(s => `- **${s.l}**: 来期 ${signPct(s.g1)}、3年後まで年 ${signPct(s.g3)}（${s.n}社）`),
      "各社の過去の決算と今期の期中決算から作った予測を、業界ごとに真ん中の値で並べました。売上100億円以上の会社が対象です。"].join("\n"),
      html: qaTable(secs.slice(0, 10), [{ h: "業界", l: 1, v: s => `<a href="#fc=s=${s.s}&k=${k}">${esc(s.l)}</a>` }, { h: "来期", v: s => signPct(s.g1) }, { h: "3年後（年）", v: s => signPct(s.g3) }, { h: "社数", v: s => s.n }]) + more(href, "伸びそうな会社と業界の一覧へ"),
      chips: [`${top[0]?.l || "建設業"}で伸びそうな会社は？`, low ? "来年伸びそうな業界は？" : "売上が減りそうな業界は？"] };
  }
  const big = rows.filter(c => (c.ry ?? 0) >= (rows.length > 60 ? 1e11 : 1e10));
  const list = big.filter(c => fcVal(c, k) != null).sort((a, b) => dir * (fcVal(a, k) - fcVal(b, k))).slice(0, 8);
  if (!list.length) return null;
  return { a: [`**${label}で、${FC_SORT[k]}が${low ? "小さい" : "大きい"}会社（予測）**`,
    ...list.slice(0, 5).map(c => `- **${short(c.name)}**（${place(c)}）: 来期の売上 ${signPct(c.g1 - 1)}、3年後まで年 ${signPct(cagr(c.g3, 3))}${c.ytd ? "（今期の期中決算あり）" : ""}`),
    `過去の決算と今期の期中決算から決まった式で予測した目安です。${rows.length > 60 ? "売上1,000億円以上" : "売上100億円以上"}の会社から選んでいます。`].join("\n"),
    html: qaTable(list, [{ h: "会社", l: 1, v: c => `<a href="#co=${c.id}&t=fc"><i class="dot ${c.market}"></i>${esc(short(c.name))}</a>` }, { h: "直近の売上", v: c => moneyCell(c.revenue, c.currency, "JPY") },
      { h: "来期", v: c => signPct(c.g1 - 1) }, { h: "3年後（年）", v: c => signPct(cagr(c.g3, 3)) }, { h: "3年後の利益", v: c => signPct(fcVal(c, "p3")) }]) + more(href, "伸びそうな会社の一覧へ"),
    chips: [`${short(list[0].name)}の3年後の売上は？`, "来年伸びそうな業界は？"] };
}

// ---------------------------------------------------------------- 入口: 時間を動かす未来マップ ＋ 今日の未来ランキング
const fcYenS = y => y >= 1e12 ? (y / 1e12).toFixed(y >= 1e13 ? 0 : 1) + "兆円" : Math.round(y / 1e8).toLocaleString("ja-JP") + "億円";
// 米国の会社名は「NVIDIA CORP」のような大文字が多いので、カードでは読みやすく整える
const fcNm = n => short(String(n).replace(/\s*\/[^/]*\/$/, "").replace(/\b([A-Z])([A-Z]{3,})\b/g, (m, a, b) => a + b.toLowerCase()).replace(/,? (Corp|Corporation|Inc|Co|Ltd|Lp|Plc|Holdings)\.?(?=\s|$)/gi, "").trim());
const FC_WHEN = ["今", "1年後", "2年後", "3年後"];
const fcG = (c, h) => h === 0 ? 1 : c["g" + h];
const fcM = (c, h) => h === 0 ? c.m0 : h === 1 ? c.m1 : h === 2 ? (c.m1 != null && c.m3 != null ? (c.m1 + c.m3) / 2 : c.m1) : c.m3;

// 国の切り替え（日本／アメリカ／全体）。初期は日本、選んだものは次に開いたときも残す
const FC_MK = [["jp", "日本"], ["us", "アメリカ"], ["all", "全体"]];
const fcHomeMk = () => { try { const v = localStorage.getItem("fcHomeMk"); return FC_MK.some(([k]) => k === v) ? v : "jp"; } catch { return "jp"; } };
async function homeForecast(el, mk = fcHomeMk()) {
  const U = await loadUni(); if (!U || !el.isConnected) return;
  const allRows = await fcRows(U); if (!allRows.length || !el.isConnected) return;
  const rows = mk === "all" ? allRows : allRows.filter(c => c.market === mk);
  const byId = Object.fromEntries(rows.map(c => [c.id, c]));
  const focus = INDEX.companies.map(w => byId[w.id] && { ...byId[w.id], name: w.name, grp: w.sector }).filter(Boolean);
  const mkL = FC_MK.find(([k]) => k === mk)[1], fcHref = mk === "all" ? "#fc" : `#fc=m=${mk}`;
  const grps = { all: "すべて", ...Object.fromEntries(Object.entries(INDEX.sectors).filter(([k]) => focus.some(c => c.grp === k))) };
  const fin = new Set(U.financial || []);
  const nf = rows.filter(c => !fin.has(c.sector)), big = nf.filter(c => (c.ry ?? 0) >= 1e12);
  const p3 = c => c.m0 > 0.03 && c.m3 != null ? c.g3 * c.m3 / c.m0 - 1 : null;
  const top = (a, f, n = 5, d = -1) => a.filter(c => f(c) != null && isFinite(f(c))).sort((x, y) => d * (f(x) - f(y))).slice(0, n);
  const secs = Object.entries(U.sectors).filter(([s]) => !fin.has(s)).map(([s, l]) => {
    const rs = nf.filter(c => c.sector === s && (c.ry ?? 0) >= 1e10); return { s, l, n: rs.length, g: median(rs.map(c => c.g1 - 1)) };
  }).filter(s => s.n >= 10).sort((a, b) => b.g - a.g);
  const card = (tag, tc, h, sub, list, val, yen, href) => {
    const mx = Math.max(...list.map(c => Math.abs(val(c)))) || 1;
    return `<article class="fcx-card"><span class="fcx-tag ${tc}">${tag}</span><h3>${h}</h3><p class="fcx-sub">${sub}</p><ol>${list.map((c, i) => { const v = val(c);
      return `<li><a href="#co=${c.id}&t=fc">${i + 1}. <i class="dot ${c.market}"></i>${esc(fcNm(c.name))}</a><b class="${yen ? "" : cls(v)}">${yen ? fcYenS(v) : signPct(v)}</b><span class="fcx-mini"><i class="${v < 0 ? "neg" : ""}" style="width:${(Math.abs(v) / mx * 100).toFixed(0)}%"></i></span></li>`; }).join("")}</ol><a class="fcx-more" href="${href}">もっと見る →</a></article>`;
  };
  el.innerHTML = `<div class="fcx-mk"><div class="seg" id="fcx-mk" role="group" aria-label="国">${FC_MK.map(([k, l]) => `<button type="button" data-v="${k}" aria-pressed="${k === mk}">${l}</button>`).join("")}</div></div>
    <div class="fcx-grid"><section class="panel"><div class="panel-head"><div><h2>時間を動かして、3年後を見る</h2><p class="muted">建設・ハウスメーカーの重点${focus.length}社（${mkL}）。丸の大きさ＝売上、横＝営業利益率、縦＝今からの売上の伸び</p></div>
      <p class="chips" id="fcx-grp">${Object.entries(grps).map(([k, l]) => `<button type="button" class="chip" data-g="${k}" aria-pressed="${k === "all"}">${esc(l)}</button>`).join("")}</p></div>
      <div class="fcx-tl"><span class="fcx-yr" id="fcx-yr">今</span><button type="button" class="fcx-play" id="fcx-play">▶ 再生</button>
        <div class="fcx-tr"><input type="range" id="fcx-t" min="0" max="3" step="1" value="0" aria-label="時点（今〜3年後）"><div class="fcx-ticks">${FC_WHEN.map(w => `<span>${w}</span>`).join("")}</div></div></div>
      <svg id="fcx-map" viewBox="0 0 760 460" role="img" aria-label="重点企業の売上と利益率の予測マップ"></svg>
      <p class="fcx-legend"><span><i class="dot jp"></i>日本</span><span><i class="dot us"></i>米国</span><span>丸を押すと会社の未来予測へ</span></p></section>
    <aside class="panel"><h2 class="fcx-h">売上の大きさ順位</h2><p class="muted small" id="fcx-rs"></p><ol class="fcx-rank" id="fcx-rank"></ol></aside></div>
    <div class="fcx-head"><h2>今日の未来ランキング</h2><a class="btn-soft" href="${fcHref}">一覧で見る →</a></div>
    <section class="panel fcx-strip"><b>来期の業界の伸び（${mkL}、中央値）</b><div>${secs.map(s => `<a class="chip" href="#fc=s=${s.s}${mk === "all" ? "" : "&m=" + mk}"><b>${esc(s.l)}</b>&nbsp;<span class="${cls(s.g)}">${signPct(s.g)}</span></a>`).join("")}</div></section>
    <div class="fcx-cards">
      ${card("伸びる", "", "3年で売上が一番伸びそうな大手", `${mkL}・売上1兆円以上、3年後までの年あたりの伸び`, top(big, c => cagr(c.g3, 3)), c => cagr(c.g3, 3), false, fcHref)}
      ${card("利益", "", "3年後に利益が大きく増えそうな大手", `${mkL}・売上1兆円以上、営業利益の3年後までの伸び`, top(big, p3), p3, false, fcHref)}
      ${card("注意", "warn", "来期に売上が減りそうな大手", `${mkL}・売上1兆円以上、来期の売上の伸びが小さい順`, top(big, c => c.g1 - 1, 5, 1), c => c.g1 - 1, false, fcHref)}
      ${card("規模", "vol", "3年後の建設・ハウスメーカー売上ランキング", `重点${focus.length}社、3年後の売上（円換算）`, top(focus, c => c.ry * c.g3), c => c.ry * c.g3, true, "#ind=home")}
    </div>
    <p class="note">過去の決算と今期の期中決算から決まった式で作った目安です（会社の業績予想ではありません）。</p>`;
  el.hidden = false;

  // 未来マップ（SVG。丸は CSS の transition で動く）
  const X0 = 60, X1 = 740, Y0 = 20, Y1 = 420, xm = [-0.05, 0.2], ym = [-0.25, 0.85];
  const sx = v => X0 + (Math.max(xm[0], Math.min(xm[1], v ?? 0)) - xm[0]) / (xm[1] - xm[0]) * (X1 - X0);
  const sy = v => Y1 - (Math.max(ym[0], Math.min(ym[1], v)) - ym[0]) / (ym[1] - ym[0]) * (Y1 - Y0);
  const maxR = Math.max(...focus.map(c => c.ry * Math.max(1, c.g3)));
  const rr = y => 4 + 38 * Math.sqrt(Math.max(0, y) / maxR);
  let grid = "";
  for (let i = -1; i <= 4; i++) { const v = i * 0.05; grid += `<line class="${i ? "ax" : "ax0"}" x1="${sx(v)}" x2="${sx(v)}" y1="${Y0}" y2="${Y1}"/><text class="axt" x="${sx(v)}" y="${Y1 + 16}" text-anchor="middle">${i * 5}%</text>`; }
  for (let i = -1; i <= 4; i++) { const v = i * 0.2; grid += `<line class="${i ? "ax" : "ax0"}" x1="${X0}" x2="${X1}" y1="${sy(v)}" y2="${sy(v)}"/><text class="axt" x="${X0 - 6}" y="${sy(v) + 4}" text-anchor="end">${i > 0 ? "+" : ""}${i * 20}%</text>`; }
  grid += `<text class="axt" x="${X1}" y="${Y1 + 34}" text-anchor="end">営業利益率 →</text><text class="axt" x="${X0}" y="${Y0 - 6}">↑ 今からの売上の伸び</text>`;
  const svg = $("#fcx-map", el), sorted = [...focus].sort((a, b) => b.ry - a.ry);
  svg.innerHTML = grid + sorted.map(c => `<a href="#co=${c.id}&t=fc"><circle data-id="${c.id}" fill="var(--${c.market}-soft)" stroke="var(--${c.market})" stroke-width="1.2"><title>${esc(c.name)}</title></circle></a>`).join("")
    + sorted.map(c => `<text class="lb" data-id="${c.id}" text-anchor="middle">${esc(short(c.name))}</text>`).join("");
  let t = 0, grp = "all", timer = null;
  const draw = () => {
    $("#fcx-yr", el).textContent = FC_WHEN[t];
    const show = focus.filter(c => grp === "all" || c.grp === grp), on = new Set(show.map(c => c.id));
    const named = new Set([...show].sort((a, b) => b.ry - a.ry).slice(0, grp === "all" ? 9 : 99).map(c => c.id));
    for (const c of focus) {
      const ci = $(`circle[data-id="${c.id}"]`, svg), lb = $(`text[data-id="${c.id}"]`, svg);
      const g = fcG(c, t), x = sx(fcM(c, t)), y = sy(g - 1), r = rr(c.ry * g);
      ci.setAttribute("cx", x); ci.setAttribute("cy", y); ci.setAttribute("r", r); ci.style.opacity = on.has(c.id) ? 1 : 0.08; ci.style.pointerEvents = on.has(c.id) ? "" : "none";
      lb.setAttribute("x", x); lb.setAttribute("y", y - r - 3); lb.style.opacity = on.has(c.id) && named.has(c.id) ? 1 : 0;
    }
    const rk = [...show].sort((a, b) => b.ry * fcG(b, t) - a.ry * fcG(a, t)).slice(0, 10), mx = rk.length ? rk[0].ry * fcG(rk[0], t) : 1;
    $("#fcx-rs", el).textContent = `${FC_WHEN[t]}の売上（円換算）、上位${rk.length}社`;
    $("#fcx-rank", el).innerHTML = rk.map((c, i) => { const y = c.ry * fcG(c, t), d = fcG(c, t) - 1;
      return `<li><span class="n">${i + 1}</span><a href="#co=${c.id}&t=fc"><i class="dot ${c.market}"></i>${esc(short(c.name))}</a><span><b>${fcYenS(y)}</b>${t ? ` <small class="${cls(d)}">${signPct(d)}</small>` : ""}</span><i class="bar ${c.market}" style="width:${(y / mx * 100).toFixed(1)}%"></i></li>`; }).join("");
  };
  const setT = v => { t = v; $("#fcx-t", el).value = v; draw(); };
  $("#fcx-t", el).oninput = e => { clearInterval(timer); setT(+e.target.value); };
  $("#fcx-grp", el).onclick = e => { const b = e.target.closest("[data-g]"); if (!b) return; grp = b.dataset.g; $("#fcx-grp", el).querySelectorAll("[data-g]").forEach(x => x.setAttribute("aria-pressed", x === b)); draw(); };
  $("#fcx-mk", el).onclick = e => { const b = e.target.closest("[data-v]"); if (!b || b.dataset.v === mk) return; clearInterval(timer);
    try { localStorage.setItem("fcHomeMk", b.dataset.v); } catch {} homeForecast(el, b.dataset.v).catch(err => console.error(err)); };
  $("#fcx-play", el).onclick = () => { clearInterval(timer); setT(0); timer = setInterval(() => { if (t >= 3 || !el.isConnected) return clearInterval(timer); setT(t + 1); }, 1100); };
  draw();
}
