"use strict";
// 建設・住宅 企業分析 — data/index.json（一覧）と data/view/<id>.json（企業別）を読むだけの静的ページ

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("ca:" + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ca:" + k, JSON.stringify(v)); } catch {} },
};

// ---------------------------------------------------------------- 書式
const pct = v => v == null || !isFinite(v) ? "—" : (v * 100).toFixed(1) + "%";
const signPct = v => v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + (v * 100).toFixed(1) + "%";
const cls = v => v == null ? "" : v > 0 ? "pos" : v < 0 ? "neg" : "";
// 金額: 日本は億円、米国は百万ドル
const scale = cur => cur === "JPY" ? 1e8 : 1e6;
const unitName = cur => cur === "JPY" ? "億円" : "百万USD";
const money = (v, cur) => v == null ? "—" : Math.round(v / scale(cur)).toLocaleString("ja-JP");
const moneyU = (v, cur) => v == null ? "—" : cur === "JPY" ? money(v, cur) + "億円" : "$" + money(v, cur) + "M";
const num = (v, d = 2) => v == null ? "—" : v.toLocaleString("ja-JP", { maximumFractionDigits: d });
const ym = s => s ? s.slice(0, 7) : "—";

let INDEX = null, charts = [];
const state = { market: store.get("market", "all"), sector: store.get("sector", "all"),
                metric: store.get("metric", "op_margin"), sort: store.get("sort", ["op_margin", -1]) };

const METRICS = {
  op_margin: { label: "営業利益率", fmt: pct },
  pretax_margin: { label: "税引前利益率", fmt: pct },
  net_margin: { label: "純利益率", fmt: pct },
  roe: { label: "ROE", fmt: pct },
  equity_ratio: { label: "自己資本比率", fmt: pct },
  rev_growth: { label: "売上成長率（前年比）", fmt: signPct },
  rev_cagr3: { label: "売上成長率（3年平均）", fmt: signPct },
  latest_interim_yoy: { label: "直近の期中売上（前年同期比）", fmt: signPct },
};

function clearCharts() { charts.forEach(c => c.destroy()); charts = []; }

function baseOptions(fmtTick, extra = {}) {
  return {
    maintainAspectRatio: false, animation: false,
    interaction: { mode: "index", intersect: false },
    plugins: { legend: { labels: { color: css("--text-2"), boxWidth: 12, boxHeight: 12 } } },
    scales: {
      x: { ticks: { color: css("--text-2") }, grid: { display: false } },
      y: { ticks: { color: css("--text-2"), callback: fmtTick }, grid: { color: css("--grid") } },
    },
    ...extra,
  };
}

// ---------------------------------------------------------------- 一覧
function filtered() {
  return INDEX.companies.filter(c => (state.market === "all" || c.market === state.market)
    && (state.sector === "all" || c.sector === state.sector));
}

function segHtml(name, options, cur) {
  return `<div class="seg" role="group" aria-label="${esc(name)}">${options.map(([v, l]) =>
    `<button type="button" data-${name}="${v}" aria-pressed="${v === cur}">${esc(l)}</button>`).join("")}</div>`;
}

function renderList() {
  clearCharts();
  const sectors = Object.entries(INDEX.sectors).filter(([k]) => INDEX.companies.some(c => c.sector === k));
  $("#app").innerHTML = `
    <div class="controls">
      ${segHtml("market", [["all", "日米"], ["jp", "日本"], ["us", "米国"]], state.market)}
      ${segHtml("sector", [["all", "全業種"], ...sectors], state.sector)}
    </div>
    <section class="card">
      <div class="controls" style="margin-bottom:4px">
        <h2 style="margin:0">企業比較</h2>
        <label class="ctl">指標 <select id="metric">${Object.entries(METRICS).map(([k, m]) =>
          `<option value="${k}" ${k === state.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label>
      </div>
      <p class="note">各社の直近通期（米国は直近の10-K）。比率で比べるので通貨の違いは影響しません。棒をクリックすると企業ページへ。</p>
      <div class="chart-box" id="bar-box"><canvas id="bar"></canvas></div>
    </section>
    <section class="card tbl-wrap">
      <h2>一覧</h2>
      <p class="note">金額は日本が億円、米国が百万USD。見出しをクリックで並べ替え、行をクリックで企業ページへ。</p>
      <table id="list"></table>
    </section>`;

  document.querySelectorAll("[data-market]").forEach(b => b.onclick = () => {
    state.market = b.dataset.market; store.set("market", state.market); renderList(); });
  document.querySelectorAll("[data-sector]").forEach(b => b.onclick = () => {
    state.sector = b.dataset.sector; store.set("sector", state.sector); renderList(); });
  $("#metric").onchange = e => { state.metric = e.target.value; store.set("metric", state.metric); renderBar(); };
  renderBar();
  renderTable();
}

function renderBar() {
  charts.forEach(c => c.destroy()); charts = [];
  const m = METRICS[state.metric];
  const rows = filtered().filter(c => c[state.metric] != null).sort((a, b) => b[state.metric] - a[state.metric]);
  const box = $("#bar-box");
  box.style.height = Math.max(160, rows.length * 24 + 60) + "px";
  if (!rows.length) { box.innerHTML = '<p class="muted">データがありません。</p>'; return; }
  if (!box.querySelector("canvas")) box.innerHTML = '<canvas id="bar"></canvas>';
  const markets = [["jp", "日本", "--s1"], ["us", "米国", "--s2"]].filter(([k]) => rows.some(r => r.market === k));
  const labels = rows.map(r => r.name);
  const ds = markets.map(([k, l, c]) => ({
    label: l, data: rows.map(r => r.market === k ? r[state.metric] * 100 : null),
    backgroundColor: css(c), borderRadius: 4, borderSkipped: false, barThickness: 14, grouped: false,
  }));
  const chart = new Chart($("#bar"), {
    type: "bar", data: { labels, datasets: ds },
    options: baseOptions(null, {
      indexAxis: "y",
      interaction: { mode: "nearest", axis: "y", intersect: false },
      plugins: {
        legend: { display: markets.length > 1, labels: { color: css("--text-2"), boxWidth: 12, boxHeight: 12 } },
        tooltip: { filter: i => i.raw != null,
                   callbacks: { label: c => `${m.label}: ${m.fmt(c.raw / 100)}` } },
      },
      scales: {
        x: { ticks: { color: css("--text-2"), callback: v => v + "%" }, grid: { color: css("--grid") } },
        y: { ticks: { color: css("--text"), autoSkip: false, font: { size: 12 } }, grid: { display: false } },
      },
      onClick: (e, els) => { if (els.length) location.hash = "co=" + rows[els[0].index].id; },
    }),
  });
  charts.push(chart);
}

const COLS = [
  ["name", "会社", "l"], ["sector", "業種", "l"], ["fy_end", "決算期", ""], ["revenue", "売上高", ""],
  ["rev_growth", "前年比", ""], ["rev_cagr3", "3年平均", ""], ["op_margin", "営業利益率", ""],
  ["pretax_margin", "税引前利益率", ""], ["net_margin", "純利益率", ""], ["roe", "ROE", ""], ["equity_ratio", "自己資本比率", ""],
  ["latest_interim_yoy", "直近期中の売上前年比", ""],
];

function renderTable() {
  const [key, dir] = state.sort;
  const rows = filtered().slice().sort((a, b) => {
    const x = a[key], y = b[key];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y, "ja") : x - y) * dir;
  });
  const t = $("#list");
  t.innerHTML = `<thead><tr>${COLS.map(([k, l, c]) =>
    `<th class="sortable ${c}" data-k="${k}" ${k === key ? `aria-sort="${dir > 0 ? "ascending" : "descending"}"` : ""}>${esc(l)}${k === key ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(r => `<tr class="link" data-id="${r.id}">
      <td>${esc(r.name)}<span class="tag">${r.market === "jp" ? esc(r.code) : esc(r.code)}</span></td>
      <td class="l">${esc(INDEX.sectors[r.sector])}</td>
      <td>${ym(r.fy_end)}</td>
      <td>${moneyU(r.revenue, r.currency)}</td>
      <td class="${cls(r.rev_growth)}">${signPct(r.rev_growth)}</td>
      <td class="${cls(r.rev_cagr3)}">${signPct(r.rev_cagr3)}</td>
      <td>${pct(r.op_margin)}</td><td>${pct(r.pretax_margin)}</td><td>${pct(r.net_margin)}</td><td>${pct(r.roe)}</td><td>${pct(r.equity_ratio)}</td>
      <td class="${cls(r.latest_interim_yoy)}">${signPct(r.latest_interim_yoy)}${r.latest_interim_end ?
        `<span class="muted small"> (${ym(r.latest_interim_end)}, ${r.latest_interim_months}か月)</span>` : ""}</td>
    </tr>`).join("")}</tbody>`;
  t.querySelectorAll("th.sortable").forEach(th => th.onclick = () => {
    const k = th.dataset.k;
    state.sort = [k, state.sort[0] === k ? -state.sort[1] : (["name", "sector", "fy_end"].includes(k) ? 1 : -1)];
    store.set("sort", state.sort); renderTable();
  });
  t.querySelectorAll("tr.link").forEach(tr => tr.onclick = () => location.hash = "co=" + tr.dataset.id);
}

// ---------------------------------------------------------------- 企業ページ
async function renderCompany(id) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  let v, txt = null;
  try {
    v = await fetch(`data/view/${encodeURIComponent(id)}.json`).then(r => { if (!r.ok) throw 0; return r.json(); });
  } catch { $("#app").innerHTML = '<p>この企業のデータはまだありません。 <a href="#">一覧へ戻る</a></p>'; return; }
  try { txt = await fetch(`data/text/${encodeURIComponent(id)}.json`).then(r => r.ok ? r.json() : null); } catch {}
  document.title = `${v.name} | 建設・住宅 企業分析`;
  const cur = v.currency, U = unitName(cur), A = v.annual, years = A.map(r => ym(r.end));
  const has = k => A.some(r => r[k] != null);
  const SECT = { business: "事業の内容", policy: "経営方針・経営環境・対処すべき課題", risks: "事業等のリスク", mdna: "経営者による分析（MD&A）" };
  if (v.market === "us") Object.assign(SECT, { business: "事業概要（Item 1. Business）", risks: "リスク要因（Item 1A）", mdna: "経営者による分析（Item 7. MD&A）" });

  const annualRows = [
    ["売上高", "revenue", "m"], ["営業利益", "operating_income", "m"], ["経常利益", "ordinary_income", "m"],
    ["税引前利益", "pretax_income", "m"], ["純利益（親会社株主帰属）", "net_income", "m"],
    ["営業利益率", "op_margin", "p"], ["税引前利益率", "pretax_margin", "p"], ["純利益率", "net_margin", "p"], ["ROE", "roe", "p"],
    ["自己資本比率", "equity_ratio", "p"], ["自己資本（純資産）", "equity", "m"], ["総資産", "total_assets", "m"],
    ["営業CF", "ocf", "m"], ["投資CF", "icf", "m"], ["財務CF", "fcf_ffcf", "m"], ["FCF（営業CF＋投資CF）", "fcf", "m"],
    ["設備投資", "capex", "m"], ["現金同等物", "cash", "m"], ["EPS（基本）", "eps", "n"], ["1株配当", "dps", "n"],
    ["従業員数", "employees", "i"],
  ].filter(([, k]) => has(k));
  const cell = (r, k, t) => t === "m" ? money(r[k], cur) : t === "p" ? pct(r[k]) : t === "i" ? num(r[k], 0) : num(r[k]);
  const I = v.interim;
  const interimRows = [["売上高", "revenue", "m"], ["営業利益", "operating_income", "m"], ["純利益", "net_income", "m"],
                       ["営業利益率", "op_margin", "p"], ["税引前利益率", "pretax_margin", "p"], ["営業CF（期首から累計）", "ocf", "m"]]
    .filter(([, k]) => I.some(r => r[k] != null));

  $("#app").innerHTML = `
    <p class="back"><a href="#">← 一覧へ</a></p>
    <section class="card">
      <div class="co-head"><h2>${esc(v.name)} <span class="muted small">${esc(v.name_en || "")}</span></h2>
        <span class="muted small">${esc(v.code)} ／ ${esc(v.sector_name)} ／ ${esc(v.accounting || "")} ／ 金額は${U}</span></div>
    </section>
    <div class="grid3">
      <section class="card"><h3>売上と利益（${U}）</h3><div class="chart-box"><canvas id="c1"></canvas></div></section>
      <section class="card"><h3>収益性（%）</h3><div class="chart-box"><canvas id="c2"></canvas></div></section>
      <section class="card"><h3>キャッシュフロー（${U}）</h3><div class="chart-box"><canvas id="c3"></canvas></div></section>
    </div>
    <section class="card tbl-wrap" style="margin-top:16px">
      <h2>通期</h2>
      <table><thead><tr><th>指標</th>${years.map(y => `<th>${y}</th>`).join("")}</tr></thead>
      <tbody>${annualRows.map(([l, k, t]) => `<tr><td>${esc(l)}</td>${A.map(r => `<td>${cell(r, k, t)}</td>`).join("")}</tr>`).join("")}</tbody></table>
    </section>
    ${I.length ? `<section class="card tbl-wrap">
      <h2>${v.market === "us" ? "四半期（3か月ごと）" : "期中（半期・四半期、期首からの累計）"}</h2>
      ${v.market === "us" ? '<p class="note">第4四半期は「通期 − 第1〜3四半期」で計算した値です。</p>' : ""}
      <table><thead><tr><th>指標</th>${I.map(r => `<th>${ym(r.end)}${v.market === "jp" ? `<br><span class="muted small">${r.months}か月</span>` : ""}</th>`).join("")}</tr></thead>
      <tbody>${interimRows.map(([l, k, t]) => `<tr><td>${esc(l)}</td>${I.map(r => `<td>${cell(r, k, t)}</td>`).join("")}</tr>`).join("")}</tbody></table>
    </section>` : ""}
    <section class="card">
      <h2>開示本文の抜粋</h2>
      ${txt && Object.values(txt.sections || {}).some(Boolean) ? `<p class="note">${esc(txt.desc || "")}（提出 ${esc(txt.filed)}） <a href="${esc(txt.source)}" target="_blank" rel="noopener">原文</a></p>
        ${Object.entries(txt.sections).filter(([, b]) => b).map(([k, b]) =>
          `<details><summary>${esc(SECT[k] || k)}</summary><div class="excerpt">${esc(b)}</div></details>`).join("")}`
        : '<p class="muted">本文はまだ取得していません。</p>'}
    </section>
    <section class="card">
      <h2>出典</h2>
      <ul class="src">${v.sources.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.desc || s.type)}</a> <span class="muted">提出 ${esc(s.filed)}</span></li>`).join("")}</ul>
    </section>`;

  const series = (pairs, type, fmt) => pairs.filter(([, k]) => has(k)).slice(0, 3).map(([l, k], i) => ({
    label: l, data: A.map(r => r[k] == null ? null : fmt(r[k])), type,
    backgroundColor: css(`--s${i + 1}`), borderColor: css(`--s${i + 1}`), borderWidth: type === "line" ? 2 : 0,
    borderRadius: 4, pointRadius: 4, pointHoverRadius: 6, spanGaps: true, maxBarThickness: 26,
  }));
  const m = x => Math.round(x / scale(cur));
  const tipM = c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toLocaleString("ja-JP")}`;
  const tipP = c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toFixed(1) + "%"}`;
  const mk = (el, type, ds, tick, tip) => {
    if (!ds.length) { el.closest(".card").remove(); return; }
    const o = baseOptions(tick); o.plugins.tooltip = { callbacks: { label: tip } };
    charts.push(new Chart(el, { type, data: { labels: years, datasets: ds }, options: o }));
  };
  mk($("#c1"), "bar", series([["売上高", "revenue"], ["営業利益", "operating_income"], ["純利益", "net_income"]], "bar", m),
     v => v.toLocaleString("ja-JP"), tipM);
  mk($("#c2"), "line", series([["営業利益率", "op_margin"], ["ROE", "roe"], ["自己資本比率", "equity_ratio"]], "line", x => +(x * 100).toFixed(2)),
     v => v + "%", tipP);
  mk($("#c3"), "bar", series([["営業CF", "ocf"], ["投資CF", "icf"], ["FCF", "fcf"]], "bar", m),
     v => v.toLocaleString("ja-JP"), tipM);
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 起動
function route() {
  const m = location.hash.match(/co=([\w.-]+)/);
  if (m) renderCompany(m[1]);
  else { document.title = "建設・住宅 企業分析"; renderList(); }
}

(async () => {
  try {
    INDEX = await fetch("data/index.json").then(r => r.json());
  } catch {
    $("#app").innerHTML = '<p>データがまだありません。GitHub Actions の「決算データの更新」を実行してください。</p>';
    return;
  }
  $("#updated").textContent = ` 最終更新: ${INDEX.updated}`;
  window.addEventListener("hashchange", route);
  route();
})();
