"use strict";
// サクッとM&A — data/ の JSON を読むだけの静的ページ。
// 画面: 入口（聞く＋業界マップ） / 会社を掘る（#co=ID） / 業界で比べる（#ind=業種） / 一覧表（#list）

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("ca:" + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ca:" + k, JSON.stringify(v)); } catch {} },
};
// 国の切り替え（サイト共通）。日本／アメリカ／欧州／台湾／全体。欧州と台湾は M&A・会社ページ・業種の一覧だけ（eu.js・tw.js）。初期は日本、選んだものはブラウザに残す
const MKS = [["jp", "日本"], ["us", "アメリカ"], ["eu", "欧州"], ["tw", "台湾"], ["all", "全体"]];
let MK = (v => MKS.some(([k]) => k === v) ? v : "jp")(store.get("mk", "jp"));
const mkOn = m => MK === "all" || m === MK;           // その国を表示するか
const mkList = () => MK === "all" ? ["jp", "us"] : [MK];
const mkLabel = () => MK === "all" ? "日米" : mkt(MK); // 本文の言い方（日米／日本／米国）
const vsHtml = f => mkList().map(m => `<span class="${m}">${mkt(m)} <b>${f(m)}</b></span>`).join("");
function setMK(v) {
  if (!MKS.some(([k]) => k === v) || v === MK) return;
  MK = v; store.set("mk", v); drawMkSwitch(); route();
}
function drawMkSwitch() {
  const el = document.getElementById("mk-switch"); if (!el) return;
  el.innerHTML = MKS.map(([k, l]) => `<button type="button" data-v="${k}" aria-pressed="${k === MK}">${l}</button>`).join("");
  el.onclick = e => { const b = e.target.closest("[data-v]"); if (b) setMK(b.dataset.v); };
}
const getJSON = url => { if (/\/(TW|EU)_\w+\.json$/.test(url)) return Promise.resolve(null); // 台湾と欧州の会社は data/u/tw.json・eu.json だけ
  const k = url.match(/^data\/(.+)\/JP_C(\d{13})\.json$/); // 決算公告の会社は、会社ごとのファイルを持たない
  return k ? kkJSON(k[1], k[2]) : fetch(url).then(r => r.ok ? r.json() : null).catch(() => null); };

// ---------------------------------------------------------------- 書式
const pct = v => v == null || !isFinite(v) ? "—" : (v * 100).toFixed(1) + "%";
const signPct = v => v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + (v * 100).toFixed(1) + "%";
const cls = v => v == null ? "" : v > 0 ? "pos" : v < 0 ? "neg" : "";
const scale = cur => cur === "JPY" ? 1e8 : 1e6;
const unitName = cur => cur === "JPY" ? "億円" : "百万" + (cur || "USD");
// 1株配当は分割を調整した値（scripts/fetch.py の _adjust_dps が分割のあった期だけ dps_adj を入れる）。配当性向は連結の1株利益で割り、計算できないときだけ有報の値（提出会社単体）
const dpsOf = r => r.dps_adj ?? r.dps ?? null;
const payoutOf = r => dpsOf(r) != null && r.eps > 0 ? dpsOf(r) / r.eps : r.payout ?? null;
const money = (v, cur) => v == null ? "—" : Math.round(v / scale(cur)).toLocaleString("ja-JP");
const CUR_JA = { EUR: "ユーロ", GBP: "ポンド", SEK: "スウェーデンクローナ", NOK: "ノルウェークローネ", DKK: "デンマーククローネ", CHF: "スイスフラン", PLN: "ズロチ", HUF: "フォリント", ISK: "アイスランドクローナ" };
const moneyU = (v, cur) => v == null ? "—" : cur === "JPY" ? bigYen(v) : cur === "USD" || !cur ? "$" + money(v, cur) + "M" : cur === "TWD" ? (Math.abs(v) < 1e10 ? num(v / 1e8, 1) + "億台湾ドル" : bigYen(v).replace("円", "台湾ドル")) : CUR_JA[cur] ? (Math.abs(v) < 1e10 ? num(v / 1e8, 1) + "億" + CUR_JA[cur] : bigYen(v).replace("円", CUR_JA[cur])) : money(v, cur) + "百万" + cur;
const bigYen = v => { const oku = Math.round(v / 1e8); return oku >= 10000 ? `${Math.floor(oku / 10000)}兆${(oku % 10000).toLocaleString("ja-JP")}億円` : `${oku.toLocaleString("ja-JP")}億円`; };
const num = (v, d = 2) => v == null ? "—" : v.toLocaleString("ja-JP", { maximumFractionDigits: d });
const ym = s => s ? s.slice(0, 7) : "—";
const mkt = m => m === "jp" ? "日本" : m === "tw" ? "台湾" : m === "eu" ? "欧州" : "米国";
// 通貨をまたいで比べるときの円の目安（1通貨単位あたり）。本体は data/fx.json（起動時に読み込んで上書き）。表に無い通貨は換算しない
const FX = { JPY: 1, USD: 150, EUR: 162, GBP: 190, CHF: 170, CAD: 108, AUD: 98, TWD: 4.7, CNY: 21, HKD: 19, KRW: 0.108, INR: 1.75, VND: 0.0058 };
let FX_AS_OF = "目安", CUR_CTRY = {};
const fxReady = getJSON("data/fx.json").then(d => { if (d?.jpy) { Object.assign(FX, d.jpy); FX_AS_OF = d.as_of || FX_AS_OF; CUR_CTRY = d.country_by_currency || {}; } });
const toYen = (v, cur) => v == null || FX[cur || "USD"] == null ? null : v * FX[cur || "USD"];
const yenSize = c => toYen(c.revenue, c.currency);
// 比べるときにそろえる通貨: 日本の会社が混じれば円、米国上場の会社だけならドル
const cmpCur = rows => rows.some(c => c.market === "jp" || c.currency === "JPY" || c.cur === "JPY") ? "JPY" : "USD";
// v（cur 建て）を to 建てに直して書く。換算したものには「約」を付ける。換算できない通貨は元のまま
const moneyIn = (v, cur, to) => { cur ||= "USD"; if (v == null) return "—"; if (cur === to) return moneyU(v, cur);
  const y = toYen(v, cur); return y == null || !FX[to] ? moneyU(v, cur) : "約" + moneyU(y / FX[to], to); };
// 表のセル用: 換算値＋小さく元の通貨
const moneyCell = (v, cur, to) => { cur ||= "USD"; return v == null || cur === to || toYen(v, cur) == null ? moneyU(v, cur) : `${moneyIn(v, cur, to)}<small class="orig">${moneyU(v, cur)}</small>`; };
const fxNote = (rows, to) => { const cs = [...new Set(rows.map(c => c.currency || c.cur || "USD"))].filter(c => c !== to);
  return cs.length ? `${to === "JPY" ? "円" : "ドル"}以外の通貨（${cs.join("・")}）の会社は、${FX_AS_OF}の為替（1ドル${FX.USD}円${cs.filter(c => c !== "USD").slice(0, 3).map(c => `、1${c}=${FX[c] ?? "?"}円`).join("")}など）で${to === "JPY" ? "円" : "ドル"}に直して比べています。` : ""; };
// 国の表示。米国上場の外国企業（20-F・40-F など）は「ベトナム・米国上場」のように本社の国を添える
const CTRY_JA = { VN: "ベトナム", CN: "中国", HK: "香港", TW: "台湾", KR: "韓国", JP: "日本", IN: "インド", SG: "シンガポール", ID: "インドネシア",
  PH: "フィリピン", TH: "タイ", MY: "マレーシア", KZ: "カザフスタン", AE: "アラブ首長国連邦", IL: "イスラエル", TR: "トルコ", GB: "英国", IE: "アイルランド",
  NL: "オランダ", DE: "ドイツ", FR: "フランス", IT: "イタリア", ES: "スペイン", CH: "スイス", SE: "スウェーデン", DK: "デンマーク", NO: "ノルウェー",
  FI: "フィンランド", BE: "ベルギー", LU: "ルクセンブルク", CA: "カナダ", MX: "メキシコ", BR: "ブラジル", AR: "アルゼンチン", CL: "チリ", CO: "コロンビア",
  PE: "ペルー", AU: "豪州", NZ: "ニュージーランド", ZA: "南アフリカ", BM: "バミューダ", KY: "ケイマン諸島", GR: "ギリシャ", CY: "キプロス", MC: "モナコ",
  UY: "ウルグアイ", PA: "パナマ", RU: "ロシア", JE: "ジャージー", GG: "ガーンジー", VG: "英領バージン諸島",
  // SEC の国コード（X0＝英国 など）のまま入っている会社もある
  X0: "英国", F4: "中国", K3: "香港", L3: "イスラエル", U0: "シンガポール", D0: "バミューダ", C3: "豪州", L2: "アイルランド", J3: "ギリシャ", E9: "ケイマン諸島", D5: "ブラジル", V8: "スイス", P7: "オランダ", N8: "マレーシア", F5: "台湾",
  O5: "メキシコ", M5: "韓国", M0: "日本", C0: "アラブ首長国連邦", N4: "ルクセンブルク", K7: "インド", I0: "フランス", C9: "ベルギー", C1: "アルゼンチン", "2M": "ドイツ", L6: "イタリア", T3: "南アフリカ", W8: "トルコ", V7: "スウェーデン",
  G7: "デンマーク", Q8: "ノルウェー", H9: "フィンランド", U3: "スペイン", F3: "チリ", D8: "英領バージン諸島", Q2: "ニュージーランド", R1: "パナマ", O9: "モナコ", F8: "コロンビア", W1: "タイ", R6: "フィリピン", Y7: "ガーンジー", Y9: "ジャージー",
  A0: "カナダ", A1: "カナダ", A2: "カナダ", A6: "カナダ", A8: "カナダ", Z4: "カナダ" };
const country = c => { if (c.market === "jp") return null; const k = c.country || c.ctry;
  if (k && k !== "US") return CTRY_JA[k] || CTRY_JA[String(k).toUpperCase()] || k;
  const cur = c.currency || c.cur; return cur && cur !== "USD" ? CUR_CTRY[cur] || cur + "圏" : null; };
const place = c => c.market === "jp" ? "日本" : c.market === "tw" ? "台湾" : c.market === "eu" ? euCtry(c) : country(c) ? `${country(c)}・米国上場` : "米国";
const margin = c => c.pretax_margin ?? c.op_margin;
const median = a => { const s = a.filter(x => x != null).sort((x, y) => x - y); const n = s.length; return !n ? null : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

let INDEX = null, DIGEST = {}, charts = [];
function clearCharts() { charts.forEach(c => c.destroy()); charts = []; }
const ASK = (window.ASK_ENDPOINT || "").trim();

// ---------------------------------------------------------------- 音声入力（ブラウザ内蔵の音声認識。追加料金なし）
// Chrome（PC・Android）、Edge、Safari（iPhone・Mac）で使える。未対応のブラウザやアプリ内ブラウザでは、
// ボタンを押すとキーボードのマイク（音声入力）を案内する。話し終えたら、そのまま質問を送る。
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const MIC_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
let micNow = null; // 聞いている最中の認識（同時に一つだけ）
function addMic(form, input) {
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "mic"; btn.innerHTML = MIC_SVG;
  btn.setAttribute("aria-label", "声で入力"); btn.title = "声で入力";
  input.after(btn);
  const ph = input.placeholder;
  // 案内やエラーは欄の下に出す（スマホでは欄の中に収まらないので）
  const msg = document.createElement("p"); msg.className = "mic-msg"; msg.setAttribute("role", "status"); msg.hidden = true;
  form.after(msg);
  let tip = 0;
  const say = (t, ms = 6000) => { clearTimeout(tip); msg.textContent = t; msg.hidden = !t; if (t) tip = setTimeout(() => msg.hidden = true, ms); };
  const submit = () => form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true }));
  btn.onclick = () => {
    if (!SpeechRec) { input.focus(); say("このブラウザは声の入力に未対応です。キーボードのマイクボタンで話して、そのあと「聞く」を押してください。", 9000); return; }
    if (micNow) { micNow.stop(); return; } // もう一度押すと止める
    const rec = new SpeechRec();
    rec.lang = "ja-JP"; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
    let text = "", failed = false;
    rec.onresult = e => { text = [...e.results].map(r => r[0].transcript).join(""); input.value = text; };
    rec.onerror = e => {
      failed = true;
      say(e.error === "not-allowed" || e.error === "service-not-allowed" ? "マイクの使用が許可されていません。ブラウザ（アプリ）の設定でマイクを許可してください。"
        : e.error === "no-speech" ? "聞き取れませんでした。もう一度マイクを押して話してください。"
        : e.error === "network" ? "音声認識につながりませんでした。通信を確かめてください。"
        : e.error === "aborted" ? "" : "声の入力ができませんでした。キーボードのマイクボタンもお使いいただけます。");
    };
    rec.onend = () => {
      micNow = null; btn.classList.remove("on"); btn.setAttribute("aria-pressed", "false");
      input.placeholder = ph; if (!failed) say("");
      text = text.trim();
      if (text) { input.value = text; submit(); } // 話し終えたらそのまま聞く
    };
    input.value = ""; input.placeholder = "どうぞ、話してください…"; say("");
    btn.classList.add("on"); btn.setAttribute("aria-pressed", "true");
    micNow = rec;
    try { rec.start(); } catch { rec.onend(); }
  };
}

// ================================================================ 問いかけ欄（会社・業界・全体で共通）
const chats = {}; // target → [{q, a, pre}]
function askPanel(el, { target, title, note, faq = [], placeholder, srcLabel = () => "", base = {} }) {
  const log = chats[target] ||= [];
  const ctx = log.ctx ||= {}; // 前の質問の業界・国（「日本は？」のような続きの質問に使う）
  const draw = () => {
    el.innerHTML = `
      <div class="ask-head"><h2>${esc(title)}</h2><p>${esc(note)}</p></div>
      <div class="ask-log" aria-live="polite">${log.map(m => `
        <div class="bubble q">${esc(m.q)}</div>
        <div class="bubble a${m.html ? " wide" : ""}">${fmtAnswer(m.a)}${m.html || ""}${m.chips?.length ? `<div class="qa-next">${m.chips.map(c => `<button type="button" data-q="${esc(c)}">${esc(c)}</button>`).join("")}</div>` : ""}${m.src ? `<span class="src-line">出典 ${esc(m.src)}</span>` : ""}
          ${m.pre ? '<span class="src-line">あらかじめ用意した回答</span>' : ""}${m.calc ? '<span class="src-line">決算データ（有価証券報告書・10-K の XBRL）をその場で集計した回答</span>' : ""}</div>`).join("")}</div>
      ${faq.length ? `<div class="ask-faq"><span class="lbl">${log.length ? "ほかにも" : "よくある質問"}</span>
        ${faq.filter(f => !log.some(m => m.q === f.q)).slice(0, 4).map((f, i) => `<button type="button" data-faq="${faq.indexOf(f)}">${esc(f.q)}</button>`).join("")}</div>` : ""}
      <form class="ask-form">
        <label class="sr" for="ask-${esc(target)}">${esc(title)}</label>
        <input id="ask-${esc(target)}" name="q" maxlength="500" autocomplete="off" placeholder="${esc(placeholder || "何でも聞いてください")}">
        <button type="submit" aria-label="送信"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
      </form>
      <p class="ask-foot">${ASK ? "自由な質問には AI（Claude）が開示資料だけを根拠に答えます。誤りを含むことがあります。" : "質問の言葉から国・業種・会社・知りたいこと（売上、利益率、伸び、年収、DX など）を読み取り、決算データをその場で集計して答えます。"}</p>`;
    $$("[data-faq]", el).forEach(b => b.onclick = () => {
      const f = faq[+b.dataset.faq]; log.push({ q: f.q, a: f.a, src: srcLabel(f.source), pre: true }); draw();
    });
    // ボタンと、回答のグラフの棒（クリックで次の質問）。棒の中の社名リンクは会社ページへ
    $$("[data-q]", el).forEach(b => {
      b.onclick = e => { if (!e.target.closest("a")) send(b.dataset.q); };
      if (b.tagName !== "BUTTON") b.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); send(b.dataset.q); } };
    });
    addMic($(".ask-form", el), $(".ask-form input", el));
    $(".ask-form", el).onsubmit = e => { e.preventDefault(); const q = e.target.q.value.trim(), d = e.target.dataset.direct === "1"; delete e.target.dataset.direct; if (q) send(q, d); };
    // 最新の質問が欄の上に来るように（長い回答の頭から読めるように）
    const lg = $(".ask-log", el), lq = $$(".bubble.q", el).at(-1); if (lq) lg.scrollTop = lq.offsetTop - lg.offsetTop - 4;
  };
  async function send(q, direct) {
    const hit = faq.find(f => f.q === q);
    if (hit) { log.push({ q, a: hit.a, src: srcLabel(hit.source), pre: true }); return draw(); }
    if (!ASK) {
      // 文字の並び（2文字ずつ）がどれだけ重なるかで、用意した回答から最も近いものを選ぶ
      // ひらがなを区切りにして漢字・カタカナ・英数の語を取り出し、2文字ずつの重なりで最も近い回答を選ぶ
      const grams = t => { const g = new Set(); t.toLowerCase().split(/[^0-9a-z\u30a0-\u30ff\u4e00-\u9fff]+/).forEach(w => { for (let i = 0; i < w.length - 1; i++) g.add(w.slice(i, i + 2)); }); return g; };
      // 「株主構成は？」「子会社は？」のような会社についての質問は、言葉が少し重なるだけの別の回答（配当の方針など）を出さず、データから答える
      const topical = base.co && typeof askTopicsOf === "function" && (await askTopicsOf(q).catch(() => [])).length;
      const qg = topical || direct ? new Set() : grams(q); let best = null, bs = 0;
      faq.forEach(f => { const fg = grams(f.q + " " + f.a); let n = 0; qg.forEach(g => fg.has(g) && n++); const sc = n / Math.max(1, qg.size); if (sc > bs) { bs = sc; best = f; } });
      if (best && bs >= 0.5) { log.push({ q, a: `近い質問「${best.q}」の回答です。\n${best.a}`, src: srcLabel(best.source), pre: true }); return draw(); }
      // 用意した回答に無ければ、質問を読み取って決算データから組み立てる（ask.js）
      const m = { q, a: "調べています…" }; log.push(m); draw();
      try {
        const r = await answerQuestion(q, ctx, base);
        Object.assign(m, { a: r.a, html: r.html || "", chips: r.chips || [], calc: !!r.html && !r.src, src: r.src || "" });
        if (r.st) Object.assign(ctx, r.st);
      } catch (e) { console.error(e); m.a = "うまく集計できませんでした。言葉を変えてもう一度お試しください。"; m.chips = ["アメリカの住宅会社の決算状況は？"]; }
      draw();
      // 欄の中でスクロールしない（入口などの広い欄）ときは、ページごと質問の位置へ
      const lg = $(".ask-log", el); if (lg.scrollHeight <= lg.clientHeight + 2) $$(".bubble.q", el).at(-1)?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    let pass = store.get("pass", "");
    if (!pass) {
      pass = (prompt("質問するための合言葉を入れてください") || "").trim();
      if (!pass) return; store.set("pass", pass);
    }
    const m = { q, a: "考えています…" }; log.push(m); draw();
    const bubble = $$(".bubble.a", el).at(-1);
    try {
      const history = log.slice(0, -1).filter(x => !x.pre && !x.err).slice(-6).map(x => ({ q: x.q, a: x.a }));
      const r = await fetch(ASK, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, question: q, history, passcode: pass }) });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        if (r.status === 401) store.set("pass", "");
        m.a = err.error || `うまく答えられませんでした（${r.status}）`; m.err = true; return draw();
      }
      const reader = r.body.getReader(), dec = new TextDecoder(); m.a = "";
      for (;;) { const { done, value } = await reader.read(); if (done) break; m.a += dec.decode(value, { stream: true }); bubble.innerHTML = fmtAnswer(m.a); }
    } catch { m.a = "通信に失敗しました。もう一度お試しください。"; m.err = true; }
    draw();
  }
  draw();
  return { send };
}
// 回答の簡単な整形（箇条書きと太字だけ）
function fmtAnswer(t) {
  const lines = esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").split(/\n/);
  let html = "", inList = false;
  for (const l of lines) {
    const m = l.match(/^\s*(?:[-・*]|\d+[.)．])\s+(.*)/);
    if (m) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${m[1]}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    if (l.trim()) html += `<p>${l}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

// ================================================================ 入口
const SITE = "サクッとM&A"; // 画面のタイトルに使うサイト名（index.html のロゴ・og も一緒に変える）
const homeState = { sector: "all", sel: null, stars: false };

const HOME_EXAMPLES = ["積水ハウスの買収先候補は？", "物言う株主が入っている建設会社は？", "大和ハウスが住友林業を買収したら？", "トヨタの3年後の売上は？", "これから伸びそうな半導体の会社は？", "どの業界が元気？"];
function renderHome() {
  clearCharts();
  document.title = SITE;
  const secs = Object.entries(INDEX.sectors).filter(([k]) => INDEX.companies.some(c => c.sector === k));
  $("#app").innerHTML = `
    <section class="hero home hm">
      <h1 class="home-h">あの会社を買ったら、<br class="sp"><span>いくらで、何年で元が取れる？</span></h1>
      <p class="home-lead">買い手と相手を選ぶだけ。日本・米国・欧州・台湾の上場企業と、有報か決算公告のある日本の非上場企業 <b id="home-n">約13,000</b>社の決算などから、その場で試算します。</p>
    </section>
    <div id="home-deal"><section class="panel"><p class="muted">読み込み中…</p></section></div>
    <section class="panel hm-ask"><h2>会社名で探す・質問する</h2>
      <form class="search" id="search" role="search" autocomplete="off">
        <label class="sr" for="q">会社名・業界・聞きたいこと</label>
        <input id="q" name="q" placeholder="会社名、業界、聞きたいことを入れてください" aria-autocomplete="list" aria-controls="sugg">
        <button type="submit">聞く</button>
        <ul id="sugg" class="sugg" role="listbox" hidden></ul>
      </form>
      <p class="chips home-ex"><span class="muted small">たとえば</span>${HOME_EXAMPLES.map(q => `<button type="button" class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</p>
    </section>
    <section class="panel" id="home-ask" hidden></section>
    <div class="hm-map-wrap" id="home-map"></div>`;
  renderHomeMA($("#home-deal"), $("#home-map")).catch(e => { console.error(e); $("#home-deal").innerHTML = '<section class="panel"><p>M&A のデータを読み込めませんでした。時間をおいて開き直してください。</p></section>'; });
  // 検索とおすすめ
  const input = $("#q"), sugg = $("#sugg");
  const items = [...secs.map(([k, l]) => ({ type: "ind", id: k, label: l, sub: "業界を日米で比べる", keys: [l] })),
    ...INDEX.companies.map(c => ({ type: "co", id: c.id, label: c.name, sub: `${mkt(c.market)}・${INDEX.sectors[c.sector]}`, keys: [c.name, c.code, c.name_en || ""] }))];
  const norm = s => s.toLowerCase().normalize("NFKC").replace(/[\s・･]/g, "");
  // 全業種の名簿は、検索欄に触れたときに読み込んで候補に足す
  input.onfocus = async () => {
    if (items.uni) return; items.uni = true;
    const [U, NJ, X, T] = await Promise.all([loadUni(), getJSON("data/onto/names_ja.json"), loadUnl(), loadTw(), loadEu()]); if (!U) return;
    const ja = NJ?.names || {}; // 米国企業のカタカナ名（「メリテージ」「KBホーム」）でも候補に出す
    items.forEach(it => it.type === "co" && ja[it.id] && it.keys.push(...ja[it.id]));
    const have = new Set(INDEX.companies.map(c => c.id));
    Object.entries(U.sectors).forEach(([k, l]) => items.push({ type: "sec", id: k, label: l, sub: `全業種・日米 ${(U.stats[k]?.jp?.n || 0) + (U.stats[k]?.us?.n || 0)}社`, keys: [l] }));
    U.companies.forEach(([id, name, en, code, sec]) => have.has(id) || items.push({ type: "co", id, label: name,
      sub: `${id.startsWith("JP_") ? "日本" : "米国"}・${U.sectors[sec]}`, keys: [name, code, en, ...(ja[id] || [])] }));
    X.rows.forEach(c => items.push({ type: "co", id: c.id, label: c.name, sub: `日本・${c.delisted ? "最近まで上場" : "非上場"}・${U.sectors[c.sector] || "業種不明"}${c.kk && c.place ? `・${c.place}` : ""}`, keys: [c.name, c.name_en || ""] }));
    T.rows.forEach(c => items.push({ type: "co", id: c.id, label: c.name, sub: `台湾・${U.sectors[c.sector] || "業種不明"}`, keys: [c.zh, c.code, c.en, c.full, ...c.ja].filter(Boolean) }));
    EU.rows.forEach(c => c.us || items.push({ type: "co", id: c.id, label: c.name, sub: `${euCtry(c)}・${U.sectors[c.sector] || "業種不明"}`, keys: [c.name, c.en, c.full, ...c.ja] }));
    const O = await loadOnto();
    if (O) for (const kind of ["sub", "biz", "theme"]) {
      const src = kind === "sub" ? O.subs : kind === "biz" ? O.business_types : O.themes;
      Object.entries(src).forEach(([k, l]) => items.push({ type: "rel", id: `${kind}:${k}`, label: l, sub: `${REL_KIND[kind]}・日米の${kind === "sub" ? "建設業" : "全業種"}から探す`, keys: [l, ...l.split(/[・（）、/]/).filter(w => w.length >= 2)] }));
    }
    if (input.value) input.oninput();
  };
  const match = q => {
    if (!q) return [];
    // 「住宅 ゼネコン」「AI×ハウスメーカー」のような掛け合わせ
    const parts = q.split(/[\s×*＋+]+/).filter(Boolean);
    if (parts.length > 1) {
      const rel = parts.map(p => items.find(it => it.type === "rel" && it.keys.some(k => norm(k).includes(norm(p)))));
      if (rel.every(Boolean)) return [{ type: "rel", id: rel.map(r => r.id).join("+"), label: rel.map(r => r.label).join(" × "), sub: "つながりを掛け合わせて探す", keys: [q] }];
    }
    const n = norm(q), hit = items.filter(it => it.keys.some(k => norm(k).includes(n)));
    // 完全一致・前方一致を先に
    const rank = it => it.keys.some(k => norm(k) === n) ? 0 : it.keys.some(k => norm(k).startsWith(n)) ? 1 : 2;
    return hit.sort((a, b) => rank(a) - rank(b)).slice(0, 8);
  };
  const go = it => location.hash = (it.type === "co" ? "co=" : it.type === "sec" ? "sec=" : it.type === "rel" ? "rel=" : "ind=") + it.id;
  input.oninput = () => {
    const q = input.value.trim(), hits = match(q);
    sugg.innerHTML = hits.map((it, i) => `<li role="option" data-i="${i}"><b>${esc(it.label)}</b><span>${esc(it.sub)}</span></li>`).join("") +
      (q ? `<li role="option" data-ask="1"><b>「${esc(q)}」を聞く</b><span>日米の決算データから答えます</span></li>` : "");
    sugg.hidden = !q;
    $$("li", sugg).forEach(li => li.onmousedown = e => { e.preventDefault(); li.dataset.ask ? askAll(q) : go(hits[+li.dataset.i]); });
  };
  input.onblur = () => setTimeout(() => sugg.hidden = true, 100);
  addMic($("#search"), input);
  $("#search").onsubmit = e => {
    e.preventDefault();
    const q = input.value.trim(); if (!q) return;
    const hits = match(q);
    if (hits.length && (hits[0].type === "rel" && hits.length === 1 || hits[0].keys.some(k => norm(k) === norm(q) || (q.length >= 2 && hits.length === 1)))) go(hits[0]); else askAll(q);
  };
  $$(".home-ex [data-q]").forEach(b => b.onclick = () => { input.value = b.dataset.q; askAll(b.dataset.q); });
  let allPanel = null;
  function askAll(q) {
    const el = $("#home-ask"); el.hidden = false; sugg.hidden = true;
    allPanel ||= askPanel(el, { target: "all", title: "日米の全社に聞く", note: "国・業種・会社名と、知りたいこと（決算、売上、利益率、伸び、年収、DX など）を入れてください。決算データを集計して答えます。",
      faq: [], placeholder: "例：どの業界が元気？　ざっくりした聞き方で大丈夫です" });
    allPanel.send(q); el.scrollIntoView({ behavior: "smooth", block: "start" });
  }

}

// ================================================================ 業界マップ
// 業界マップ: まず日米の33業種を「業種の中央値」で1枚に並べ、業種を選ぶとその業種の会社に切り替わる
function renderMap() {
  clearCharts();
  document.title = `業界マップ | ${SITE}`;
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  loadUni().then(U => {
    if (!U) { $("#app").innerHTML = '<p>全業種のデータはまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
    if (homeState.sector !== "all" && !U.sectors[homeState.sector]) homeState.sector = "all";
    $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 業界マップ</span></nav>
    <section class="panel">
      <div class="panel-head">
        <div><h2 id="map-title">業界マップ</h2><p class="muted" id="map-lead"></p></div>
        <div class="map-ctl">
          <label class="sr" for="map-sec">業種</label>
          <select id="map-sec"><option value="all">${mkLabel()}の33業種を並べる</option>${Object.entries(U.sectors).map(([k, l]) => `<option value="${k}">${esc(l)}の会社</option>`).join("")}</select>
          <button type="button" class="chip warm" id="stars" aria-pressed="${homeState.stars}">伸びていて、利益率も高いのは？</button>
        </div>
      </div>
      <div class="legend">${mkList().map(m => `<span><i class="dot ${m}"></i>${mkt(m)}</span>`).join("")}<span class="muted" id="map-hint"></span></div>
      <div class="axis-y">↑ 稼ぐ力（税引前利益率）</div>
      <div class="map" id="map"></div><div class="axis-x">売上の伸び（3年平均）→</div>
      <div id="map-card"></div>
      <p class="note" id="map-note"></p>
    </section>
    <section class="tiles" id="tiles"></section>`;
    $("#map-sec").value = homeState.sector;
    $("#map-sec").onchange = e => { homeState.sector = e.target.value; homeState.sel = null; drawMap(); };
    $("#stars").onclick = () => { homeState.stars = !homeState.stars; $("#stars").setAttribute("aria-pressed", homeState.stars); drawMap(); };
    drawMap();
    drawTiles();
  });
}

// 円を置く共通の部品。pts: [{id, x, y, size, market, label, name, aria}]
function bubbleMap(pts, { labelIds, stars }) {
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const pad = (lo, hi, p) => [lo - (hi - lo || 0.1) * p, hi + (hi - lo || 0.1) * p];
  const [x0, x1] = pad(Math.max(-0.15, Math.min(...xs)), Math.min(0.4, Math.max(...xs)), 0.08);
  const [y0, y1] = pad(Math.max(-0.15, Math.min(...ys)), Math.min(0.4, Math.max(...ys)), 0.1);
  const mx = median(xs), my = median(ys), maxS = Math.max(...pts.map(p => p.size || 0), 1);
  const px = x => ((Math.min(x1, Math.max(x0, x)) - x0) / (x1 - x0) * 100);
  const py = y => (1 - (Math.min(y1, Math.max(y0, y)) - y0) / (y1 - y0)) * 100;
  const on = p => !stars || (p.x >= mx && p.y >= my);
  const W = $("#map").clientWidth || 800, dmax = Math.max(26, Math.min(56, W / 16)), wide = W > 600;
  $("#map").innerHTML = `
    <div class="mid-x" style="left:${px(mx)}%"></div><div class="mid-y" style="top:${py(my)}%"></div>
    <span class="quad tr">伸びて、稼いでいる</span><span class="quad tl">稼ぐが、伸び悩み</span>
    <span class="quad br">伸びるが、薄利</span><span class="quad bl">立て直し中</span>
    ${pts.slice().sort((a, b) => (b.size || 0) - (a.size || 0)).map(p => { // 大きい円を奥に
      const d = Math.round(8 + Math.sqrt((p.size || 0) / maxS) * dmax), o = on(p);
      return `<button type="button" class="bub ${p.market}${o ? "" : " dim"}${p.id === homeState.sel ? " sel" : ""}" data-id="${p.id}"
        style="left:${px(p.x)}%;top:${py(p.y)}%;width:${d}px;height:${d}px" ${o ? "" : 'tabindex="-1"'} aria-label="${esc(p.aria)}"></button>` +
        ((o && (p.id === homeState.sel || (wide && (labelIds.has(p.id) || stars))))
          ? `<span class="bub-l" style="${px(p.x) > 78 ? `right:calc(${100 - px(p.x)}% + ${d / 2 + 3}px)` : `left:calc(${px(p.x)}% + ${d / 2 + 3}px)`};top:${py(p.y)}%">${esc(p.label)}</span>` : "");
    }).join("")}`;
  return { mx, my };
}

async function drawMap() {
  const U = await loadUni(); if (!U || !$("#map")) return;
  const sec = homeState.sector, fin = new Set(U.financial || []);
  if (sec === "all") {
    // 業種ごと・国ごとに1つの円（売上100億円以上の会社の中央値）。円の大きさはその社数
    const pts = Object.entries(U.sectors).flatMap(([k, l]) => mkList().map(m => ({ k, l, m, s: U.stats[k]?.[m] })))
      .filter(r => r.s && r.s.margin != null && r.s.growth != null && (r.s.nc || 0) >= 3)
      .map(r => ({ id: `${r.k}.${r.m}`, sec: r.k, x: r.s.growth, y: r.s.margin, size: r.s.nc, market: r.m,
        label: `${MK === "all" ? mkt(r.m) + "の" : ""}${r.l.replace(/、商品先物取引業/, "")}${fin.has(r.k) ? "※" : ""}`, aria: `${mkt(r.m)}の${r.l}：売上の伸び${signPct(r.s.growth)}、利益率${pct(r.s.margin)}、${r.s.nc}社` }));
    // 名前は真ん中から離れた（特徴のある）業種に付ける。真ん中に固まる円の名前は重なって読めないため
    const mxx = median(pts.map(p => p.x)), myy = median(pts.map(p => p.y));
    const sx = median(pts.map(p => Math.abs(p.x - mxx))) || 0.01, sy = median(pts.map(p => Math.abs(p.y - myy))) || 0.01;
    const far = p => Math.abs(p.x - mxx) / sx + Math.abs(p.y - myy) / sy;
    const labelIds = new Set(pts.slice().sort((a, b) => far(b) - far(a)).slice(0, 16).map(p => p.id));
    bubbleMap(pts, { labelIds, stars: homeState.stars });
    $("#map-title").textContent = `業界マップ（${mkLabel()}の33業種）`;
    $("#map-lead").textContent = "円は1つの業種の「真ん中の会社」。右ほど売上が伸びていて、上ほど稼ぐ力が強い。円の大きさは社数。";
    $("#map-hint").textContent = "円を押すと、その業種の会社の地図に切り替わります";
    $("#map-note").textContent = `売上100億円以上（外貨は目安の為替で円に換算）の会社の、直近の通期決算の中央値。${mkList().map(m => `${mkt(m)} ${pts.filter(p => p.market === m).length}業種`).join("・")}（3社未満の業種は除く）。※は銀行・証券・保険・その他金融で、売上の考え方が違うため利益率は参考程度。米国は SEC の業種コードを東証33業種に読み替え。`;
    $$(".bub").forEach(b => b.onclick = () => { const p = pts.find(x => x.id === b.dataset.id); homeState.sector = p.sec; homeState.sel = null; $("#map-sec").value = p.sec; drawMap(); });
    $("#map-card").innerHTML = "";
    return;
  }
  // 業種の中の会社（売上100億円以上、日米それぞれ売上の大きい順に最大40社）
  const d = await getJSON(`data/u/sector/${sec}.json`);
  const rows = (d?.companies || []).filter(c => c.rev_cagr3 != null && margin(c) != null && (yenSize(c) ?? 0) >= 1e10 && Math.abs(margin(c)) <= 1);
  const pick = m => rows.filter(c => c.market === m).sort((a, b) => yenSize(b) - yenSize(a)).slice(0, 40);
  const cos = mkList().flatMap(pick);
  const pts = cos.map(c => ({ id: c.id, x: c.rev_cagr3, y: margin(c), size: yenSize(c), market: c.market, label: short(c.name),
    aria: `${c.name}：売上の伸び${signPct(c.rev_cagr3)}、利益率${pct(margin(c))}` }));
  const labelIds = new Set(mkList().flatMap(m => cos.filter(c => c.market === m).slice(0, MK === "all" ? 4 : 8).map(c => c.id)));
  const sn = U.sectors[sec];
  if (!cos.length) { $("#map").innerHTML = '<p class="muted" style="padding:20px">この業種には、売上100億円以上で数字のそろった会社がありません。</p>'; }
  else bubbleMap(pts, { labelIds, stars: homeState.stars });
  $("#map-title").textContent = `業界マップ（${sn}）`;
  $("#map-lead").innerHTML = `${mkLabel()}の${esc(sn)}の会社。右ほど売上が伸びていて、上ほど稼ぐ力が強い。円の大きさは売上の規模。 <a href="#" id="map-back">← 33業種に戻る</a>`;
  $("#map-back").onclick = e => { e.preventDefault(); homeState.sector = "all"; homeState.sel = null; $("#map-sec").value = "all"; drawMap(); };
  $("#map-hint").textContent = "円を押すと要点が出ます";
  $("#map-note").innerHTML = `売上100億円以上の会社のうち、${MK === "all" ? "日米それぞれ" : mkt(MK) + "の"}売上の大きい ${Math.min(40, Math.max(...mkList().map(m => pick(m).length)))}社まで。直近の通期決算。税引前利益率が無い会社は営業利益率。${fin.has(sec) ? "金融の業種は売上の考え方が違うため、利益率は参考程度。" : ""} <a href="#sec=${sec}">${esc(sn)}の全社を表で見る →</a>`;
  $$(".bub").forEach(b => b.onclick = () => { homeState.sel = b.dataset.id; drawMap(); });
  const c = cos.find(x => x.id === homeState.sel);
  $("#map-card").innerHTML = c ? `
    <div class="map-card">
      <div><span class="muted small">${place(c)}・${esc(sn)}</span><b class="nm">${esc(c.name)}</b>
        ${DIGEST[c.id]?.one_liner ? `<span class="small">${esc(DIGEST[c.id].one_liner)}</span>` : ""}</div>
      <dl><div><dt>売上</dt><dd>${moneyCell(c.revenue, c.currency, ["JPY", "USD"].includes(c.currency || "USD") ? c.currency || "USD" : "JPY")}</dd></div><div><dt>売上の伸び（3年平均）</dt><dd>${signPct(c.rev_cagr3)}</dd></div>
        <div><dt>${c.pretax_margin != null ? "税引前利益率" : "営業利益率"}</dt><dd>${pct(margin(c))}</dd></div><div><dt>ROE</dt><dd>${pct(c.roe)}</dd></div></dl>
      <a class="btn-soft" href="#co=${c.id}">この会社を掘る →</a>
    </div>` : "";
}
const short = n => n.replace(/ホールディングス|グループホールディングス/g, "HD").replace(/[・･\s]*コーポレーション/g, "").replace(/ Group| Industries| Services| Solutions| Construction| Communities| Homes?,? Inc\.?/g, "");

async function drawTiles() {
  const secs = Object.keys(INDEX.sectors).filter(k => INDEX.companies.some(c => c.sector === k));
  const cards = await Promise.all(secs.map(k => getJSON(`data/insight/sector_${k}.json`)));
  const tiles = [`<a class="tile" href="#all"><span class="muted small">全業種</span><b>33業種の利益率・伸び・ROEを日米で並べる</b></a>`,
    `<a class="tile" href="#rel="><span class="muted small">つながり</span><b>業種・事業・取り組み（AI・脱炭素など）を掛け合わせて会社を探す</b></a>`,
    `<a class="tile" href="#list"><span class="muted small">一覧で比べる</span><b>重点${INDEX.companies.length}社の主要指標を表で並べ替える</b></a>`,
    ...secs.map((k, i) => `<a class="tile" href="#ind=${k}"><span class="muted small">建設を詳しく・${esc(INDEX.sectors[k])}</span>
      <b>${esc(cards[i]?.headline || INDEX.sectors[k])}</b></a>`)];
  const el = $("#tiles"); if (el) el.innerHTML = tiles.join("");
}

// ================================================================ 会社を掘る
const coState = { tab: "dx" };
async function renderCompany(id) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  let [v, txt, ins] = await Promise.all([getJSON(`data/view/${encodeURIComponent(id)}.json`),
    getJSON(`data/text/${encodeURIComponent(id)}.json`), getJSON(`data/insight/${encodeURIComponent(id)}.json`)]);
  // 詳しく見る38社以外は、全業種のデータ（数字だけ）で表示する
  const uni = !v && !!(v = await getJSON(`data/u/view/${encodeURIComponent(id)}.json`));
  const ex = uni ? await getJSON(`data/u/text/${encodeURIComponent(id)}.json`) : null;
  if (!v) { $("#app").innerHTML = '<p>この企業のデータはまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  document.title = `${v.name} | ${SITE}`;
  let c = INDEX.companies.find(x => x.id === id), peerRows = INDEX.companies.filter(x => x.sector === v.sector);
  let uS = null;
  if (uni) {
    uS = v.sector ? await getJSON(`data/u/sector/${v.sector}.json`) : null; const all = [...(uS?.companies || [])];
    c = (isUnl(id) ? (await loadUnl()).byId[id] : all.find(x => x.id === id)) || {};
    if (isUnl(id) && c.id) all.push(c); // 上場企業の中での大きさが分かるように、この会社だけ加える（getJSON の控えには残さない）
    // 同じ業種・同じ国で、売上の規模が近い会社
    const by = c.kk && c.revenue == null ? x => toYen(x.equity, x.currency) : yenSize; // 売上が載っていない会社は純資産で並べる
    const same = all.filter(x => x.market === v.market && by(x) != null).sort((a, b) => by(b) - by(a));
    const i = Math.max(0, same.findIndex(x => x.id === id));
    peerRows = same.slice(Math.max(0, i - 7), i + 8);
  }
  c ||= {};
  const [UI, P] = await Promise.all([uni ? loadUni() : null, loadPrices()]);
  const auto = uni ? autoCard(v, c, uS, UI, ex, P) : null;
  const val = auto?.val || valuation(v, P);
  const SECT = v.market === "us"
    ? { business: "Item 1. Business", risks: "Item 1A. Risk Factors", mdna: "Item 7. MD&A" }
    : { business: "事業の内容", policy: "経営方針・対処すべき課題", risks: "事業等のリスク", mdna: "経営者による分析",
        sustainability: "サステナビリティ", rnd: "研究開発活動" };
  const srcLabel = k => !k ? "" : k === "numbers" ? "決算数値" : `${txt?.desc ? (v.market === "jp" ? "有価証券報告書" : "10-K") + "「" : "「"}${SECT[k] || k}」`;
  const tags = ins?.tags?.length ? ins.tags : [
    c.revenue != null && `売上 ${moneyU(c.revenue, c.currency)}${!["JPY", "USD"].includes(c.currency || "USD") && toYen(c.revenue, c.currency) != null ? `（${moneyIn(c.revenue, c.currency, "JPY")}）` : ""}`, c.rev_cagr3 != null && `売上の伸び 年${signPct(c.rev_cagr3)}`,
    c.roe != null && `ROE ${pct(c.roe)}`].filter(Boolean);
  if (val?.per != null) tags.push(`PER ${val.per.toFixed(1)}倍`);
  if (val?.cap != null) tags.push(`時価総額 ${capTxt(val.cap, val.cur)}`);
  // 時価総額と純資産は一番上に（2026-12-21 要望「純資産・時価総額がすぐわかるように」）
  const eqRow = [...(v.annual || [])].reverse().find(r => r.equity != null);
  const kYen = (x, cur) => cur && cur !== "JPY" && toYen(x, cur) != null ? moneyIn(x, cur, "JPY") : "";
  const kpi = [
    v.unlisted ? ["値段の目安（推定）", c.est_cap != null ? capTxt(c.est_cap, "JPY") : "—", c.est_cap != null ? `純資産 × 上場同業のPBR中央値 ${c.est_pbr.toFixed(2)}倍` : c.no_price || "株価が無く、見積もりもできません"] :
    ["時価総額", val?.cap != null ? capTxt(val.cap, val.cur) : "—",
      val?.cap != null ? [kYen(val.cap, val.cur), `株価 ${priceTxt(val.price, val.cur)}（${priceWhen(val.date, v.market, val.how)}）`].filter(Boolean).join("・") : val?.price != null ? "株価と決算の株式数がかみ合わず未計算" : "株価データなし"],
    ["純資産", eqRow ? moneyU(eqRow.equity, v.currency) : "—",
      eqRow ? [kYen(eqRow.equity, v.currency), `${ym(eqRow.end)}期末`, val?.pbr != null ? `PBR ${val.pbr.toFixed(2)}倍` : ""].filter(Boolean).join("・") : ""],
    ...(c.kk && c.revenue == null ? [["純利益", moneyU(c.net_income, "JPY")], ["総資産", moneyU(c.total_assets, "JPY")]] : [["売上の伸び（3年平均）", signPct(c.rev_cagr3)], [c.pretax_margin != null ? "税引前利益率" : "営業利益率", pct(margin(c))]]),
    ["ROE", pct(c.roe)], ["自己資本比率", pct(c.equity_ratio)]];
  const O = await loadOnto(), on = O?.byId[id] ? await ontoDetail(id) : null;
  const topicCards = ((await getJSON("data/topic/index.json"))?.cards || []).filter(t => (t.companies || []).includes(id));
  const gc = await getJSON(`data/groupco/${encodeURIComponent(id)}.json`);
  const deep = await getJSON(`data/deep/${encodeURIComponent(id)}.json`); // 中計・DX戦略（会社サイト・適時開示から手で読み取り）
  // 手で読んだ深掘りが無い会社は、有報から機械で抜き出した中計（data/u/plan/）を簡易版として出す
  const up = deep ? null : await getJSON(`data/u/plan/${encodeURIComponent(id)}.json`);
  const upOk = !!(up && (up.targets?.length || up.name || up.period || up.indicator));
  const TABS0 = uni ? [["auto", "ひと目で"], ...(ex ? [["ex", "事業とDX（原文）"]] : []), ["num", "数字の流れ"], ["raw", "出典"]] : [...(ins?.facts ? [["sum", "ひと目で"]] : []), ["dx", "DX・デジタル"], ["biz", "事業の柱"], ["strat", "戦略・課題"], ["risk", "リスク"], ["num", "数字の流れ"], ["raw", "開示の原文"]];
  const TABS1 = [TABS0[0], ...(deep || upOk ? [["plan", "中計・DX"]] : []), ...(deep?.ma ? [["ma", "M&A"]] : []), ...(deep?.tech ? [["tech", "重要技術"]] : []), ...(on ? [["rel", "つながり"]] : []), ...TABS0.slice(1)];
  const TABS = v.unlisted ? TABS1 : [["fc", "未来予測"], ...TABS1];
  if (coState.want) { coState.tab = coState.want; coState.want = null; }
  else if (!TABS.some(([k]) => k === coState.tab) || coState.id !== id) coState.tab = TABS[0][0];
  coState.id = id;

  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ ${place(v)} / ${v.sector ? `<a href="#${uni ? "sec" : "ind"}=${v.sector}">${esc(v.sector_name)}</a>` : esc(v.sector_name)} /</span><span>${esc(v.name)}</span></nav>
    <section class="co-hero">
      <div class="co-main">
        <div class="co-meta"><span class="badge ${v.market}">${place(v)} ${esc(v.code)}</span>
          <span class="muted small">${esc(txt?.desc || v.segment || "")}${v.accounting ? `・${esc(v.accounting)}` : ""}</span></div>
        <h1>${esc(v.name)}</h1>
        <p class="lead">${esc(ins?.one_liner || deep?.one_liner || auto?.lead || `${place(v)}の${v.sector_name}。直近の売上は${moneyU(c.revenue, c.currency)}${c.currency && !["JPY", "USD"].includes(c.currency) && toYen(c.revenue, c.currency) != null ? `（${moneyIn(c.revenue, c.currency, "JPY")}）` : ""}。`)}</p>
        <div class="tags">${tags.map(t => `<span>${esc(t)}</span>`).join("")}</div>
        <p class="sim-entry">${v.unlisted ? "" : `<a class="btn-soft" href="#sim=${esc(id)}">シナリオで試す →</a>`}${v.unlisted && c.est_cap == null ? "" : `<a class="btn-soft" href="#ma=${esc(id)}">M&Aで見る →</a><span class="muted small">${v.unlisted ? "" : "シナリオは打ち手を組み合わせて計算、"}M&Aは買い手候補${v.unlisted ? "" : "・買収先候補"}と2社の試算</span>`}</p>
      </div>
      <div class="kpis">${kpi.map(([l, x, n], i) => `<div${i < 2 ? ' class="big"' : ""}><span>${esc(l)}</span><b>${x}</b>${n ? `<em>${esc(n)}</em>` : ""}</div>`).join("")}</div>
    </section>
    <section class="quick" id="co-quick"></section>
    <div class="co-body">
      <div class="co-left">
        <div class="tabs" role="tablist">${TABS.map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${coState.tab === k}">${l}</button>`).join("")}</div>
        <section class="panel" id="tab-body" role="tabpanel"></section>
        <section class="panel"><h2 class="h-sm" id="peers-h"></h2><p class="chips" id="peers-tabs"></p><div id="peers"></div></section>
      </div>
      <aside class="ask" id="co-ask"></aside>
    </div>`;

  const body = $("#tab-body");
  const pointList = ps => `<ul class="points">${(ps || []).map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail)}</span>${p.source ? `<em>${esc(srcLabel(p.source))}</em>` : ""}</li>`).join("")}</ul>`;
  const noCard = key => `<p class="muted">特徴カードはまだ作られていません。開示の原文の該当部分を表示します。</p>` +
    (txt?.sections?.[key] ? `<div class="excerpt">${esc(txt.sections[key].slice(0, 3000))}…</div>` : "");
  const drawTab = () => {
    clearCharts();
    $$("[data-tab]").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === coState.tab));
    const t = coState.tab;
    if (t === "ex") body.innerHTML = `<h2>事業の内容</h2><p>${esc(ex.business || "—")}</p>
      <h3>DX・デジタル・AI に触れた文</h3>${ex.dx?.length ? `<ul class="quotes">${ex.dx.map(q => `<li>${esc(q)}</li>`).join("")}</ul>`
        : '<p class="muted">年次報告書の本文に、DX・デジタル・AI などに触れた文は見つかりませんでした。</p>'}
      <p class="note">要約ではなく、${esc(ex.desc || "年次報告書")}の本文から機械的に抜き出した原文です${v.market === "us" ? "（英語のまま）" : ""}。<a href="${esc(ex.url)}" target="_blank" rel="noopener">原文を開く</a></p>`;
    if (t === "auto") body.innerHTML = `<h2>ひと目でつかむ</h2>
      ${v.about ? `<p>${esc(v.about)}</p>` : ""}${ex?.business ? `<p>${esc(ex.business.split(/(?<=。)|(?<=\.)\s/)[0].slice(0, 220))}</p>` : ""}
      <div class="facts">${auto.facts.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}</em></div>`).join("")}</div>
      ${pointList(auto.points)}
      ${v.kk ? `<p class="note">官報に載った決算公告の数字です。${v.annual.some(r => r.revenue != null) ? "" : "売上を公告に載せる義務があるのは大会社（資本金5億円以上か負債200億円以上）だけなので、この会社の売上は分かりません。"}業種は、会社名・法人の届け出・上場企業の子会社一覧から機械的に見分けた推定で、違っていることがあります。親会社は、上場企業などの有報の子会社一覧に同じ名前があるときだけ出しています。</p>` : ""}<p class="note">決算の数字と年次報告書の本文から、決まった手順で自動で作った要点です（人や AI が読んでまとめたものではありません）。中央値は同じ国・同じ業種で売上100億円以上の会社。${val?.cap != null ? "時価総額は 株価 × 株式数（日本の会社は自己株式を除く）の概算です。" : ""}${val?.price != null && PRICES?.source?.[v.market] ? `株価は${esc(PRICES.source[v.market])}（${esc(priceWhen(val.date, v.market, val.how))}）で、今の株価とは違います。` : ""}</p>`;
    if (t === "sum") body.innerHTML = `<h2>ひと目でつかむ</h2>
      <div class="facts">${ins.facts.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}</em></div>`).join("")}</div>
      ${segChart(ins.segments, v.market)}${regionChart(ins.regions, v.market)}
      <p class="note">${esc(ins.doc_desc || "")}の本文から Claude が読み取ってまとめました。数字は丸めています。</p>`;
    if (t === "dx") {
      const qs = dxSentences(txt), th = (on?.themes || []);
      body.innerHTML = `<h2>DX・デジタルへの取り組み</h2>` + (ins ? `<p>${esc(ins.dx.summary)}</p>${pointList(ins.dx.points)}` : noCard(v.market === "jp" ? "policy" : "business"))
        + (th.length ? `<h3>年次報告書で触れている取り組みテーマ</h3><p class="chips">${th.map(x => `<a class="chip" href="#rel=theme:${x.id}">${esc(O.themes[x.id])} <span class="muted">${x.n}</span></a>`).join("")}</p><p class="note">数字は言及の回数。チップを押すと、同じテーマに取り組む会社の一覧へ移ります。</p>` : "")
        + (qs.length ? `<h3>原文でデジタル・AI・システムなどに触れている文</h3><ul class="quotes">${qs.map(x => `<li>${esc(x.t)}<br><span class="muted small">「${esc(x.sec)}」より</span></li>`).join("")}</ul>` : "")
        + `<p class="chips lm-ask"><span class="muted small">質問欄で深掘り</span><button type="button" class="chip" data-ask="${esc(short(v.name))}のDXは？">同業とDXを比べる</button><button type="button" class="chip" data-ask="${esc(v.sector_name === "建設業" && O?.byId[id]?.sub ? (O.subs[O.byId[id].sub] || "") : v.sector_name)}でAIに取り組む会社は？">同じ業界でAIに取り組む会社</button></p>`;
      $$("[data-ask]", body).forEach(b => b.onclick = () => { const f = $("#co-ask .ask-form"); if (!f) return; f.q.value = b.dataset.ask; f.dataset.direct = "1"; f.requestSubmit(); f.scrollIntoView({ behavior: "smooth", block: "nearest" }); });
    }
    if (t === "biz") body.innerHTML = `<h2>事業の柱</h2>` + (ins ? `<p>${esc(ins.business.summary)}</p><div class="pillars">${ins.business.pillars.map(p => `<div><b>${esc(p.name)}</b><span>${esc(p.detail)}</span></div>`).join("")}</div>` : noCard("business"));
    if (t === "strat") body.innerHTML = `<h2>戦略と課題</h2>` + (ins ? `<p>${esc(ins.strategy.summary)}</p>${pointList(ins.strategy.points)}` : noCard(v.market === "jp" ? "policy" : "mdna"));
    if (t === "risk") body.innerHTML = `<h2>主なリスク</h2>` + (ins ? pointList(ins.risks) : noCard("risks"));
    if (t === "rel") { body.innerHTML = relTab(O, on, ins, txt?.sections?.business || ex?.business || "", topicCards, gc);
      $$("[data-jump]", body).forEach(a => a.onclick = e => { e.preventDefault(); document.getElementById(a.dataset.jump)?.scrollIntoView({ behavior: "smooth", block: "start" }); });
      $$("[data-ask]", body).forEach(b => b.onclick = () => { const f = $("#co-ask .ask-form"); if (!f) return; f.q.value = b.dataset.ask; f.dataset.direct = "1"; f.requestSubmit(); f.scrollIntoView({ behavior: "smooth", block: "nearest" }); }); }
    if (t === "ma") { body.innerHTML = maDeepHtml(deep.ma, Infinity, v.market === "us") + `<p class="qa-more"><a href="#ma=${esc(id)}">買い手候補・買収先候補と試算を見る →</a></p>`; return; }
    if (t === "tech") { body.innerHTML = techTab(deep, v); return; }
    if (t === "plan") { body.innerHTML = deep ? planTab(deep, v) : autoPlanTab(up, v, ex);
      $$("[data-ask]", body).forEach(b => b.onclick = () => { const f = $("#co-ask .ask-form"); if (!f) return; f.q.value = b.dataset.ask; f.dataset.direct = "1"; f.requestSubmit(); f.scrollIntoView({ behavior: "smooth", block: "nearest" }); }); }
    if (t === "num") drawNumbers(body, v, ins);
    if (t === "fc") drawForecast(body, v, id, ins);
    if (t === "raw") body.innerHTML = `<h2>開示の原文</h2>` + (txt && Object.values(txt.sections || {}).some(Boolean)
      ? `<p class="note">${esc(txt.desc || "")}（提出 ${esc(txt.filed)}） <a href="${esc(txt.source)}" target="_blank" rel="noopener">原文を開く</a></p>
        ${Object.entries(txt.sections).filter(([, b]) => b).map(([k, b]) => `<details><summary>${esc(SECT[k] || k)}</summary><div class="excerpt">${esc(b)}</div></details>`).join("")}`
      : `<p class="muted">${uni ? "この会社は決算の数字だけを集めています。事業の内容や戦略は、下の決算書類の原文でご確認ください。" : "本文はまだ取得していません。"}</p>`) +
      `<h3>決算書類</h3><ul class="src">${v.sources.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.desc || s.type)}</a> <span class="muted">提出 ${esc(s.filed)}</span></li>`).join("")}</ul>` +
      (ins ? `<p class="note">特徴カードは ${esc(ins.made)} に Claude が開示本文と決算数値を読んで作成しました。誤りを含むことがあります。</p>` : "");
  };
  $$("[data-tab]").forEach(b => b.onclick = () => { coState.tab = b.dataset.tab; drawTab(); });
  drawTab();

  // 同業比較: 売上（規模）・売上の伸び・利益率を切り替えて見る
  const PEER_M = { size: { l: "売上", v: x => yenSize(x), f: x => { const y = yenSize(x), pre = (x.currency || "JPY") === "JPY" ? "" : "約"; return pre + (y >= 1e12 ? (y / 1e12).toFixed(1) + "兆円" : Math.round(y / 1e8).toLocaleString("ja-JP") + "億円"); } }, growth: { l: "売上の前期比", v: x => x.rev_growth, f: x => signPct(x.rev_growth) },
    margin: { l: c.pretax_margin != null ? "税引前利益率" : "営業利益率", v: margin, f: x => pct(margin(x)) },
    mcap: { l: "時価総額", v: x => toYen(x.market_cap, x.currency), f: x => moneyIn(x.market_cap, x.currency, "JPY") },
    equity: { l: "純資産", v: x => toYen(x.equity, x.currency), f: x => moneyIn(x.equity, x.currency, "JPY") } };
  const drawPeers = k => {
    const M = PEER_M[k], peers = peerRows.filter(x => M.v(x) != null && isFinite(M.v(x))).sort((a, b) => M.v(b) - M.v(a));
    const mx = Math.max(1e-9, ...peers.map(x => Math.abs(M.v(x))));
    const rank = peers.findIndex(x => x.id === id);
    $("#peers-h").textContent = `${uni ? `同じ業種・同じ国で${c.kk && c.revenue == null ? "純資産" : "売上"}が近い会社` : "同じ業種の中での位置"}（${M.l}）`;
    $("#peers-tabs").innerHTML = Object.entries(PEER_M).map(([kk, m]) => `<button type="button" class="chip" aria-pressed="${kk === k}" data-pk="${kk}">${esc(m.l.replace(/（.*）/, ""))}</button>`).join("")
      + (rank >= 0 ? `<span class="muted small">${esc(short(v.name))}は ${peers.length}社中 ${rank + 1}位</span>` : "");
    $("#peers").innerHTML = peers.map(p => `<a class="peer${p.id === id ? " me" : ""}" href="#co=${p.id}">
      <span>${esc(short(p.name))}<i class="dot ${p.market}"></i></span>
      <span class="bar"><span class="${p.market}" style="width:${Math.max(0, M.v(p)) / mx * 100}%"></span></span><b>${M.f(p)}</b></a>`).join("");
    $$("[data-pk]").forEach(b => b.onclick = () => drawPeers(b.dataset.pk));
  };
  drawPeers(c.kk && c.revenue == null ? "equity" : "size");
  quickPanel(v, val, id);

  askPanel($("#co-ask"), { target: id, title: `${v.name}に聞く`, note: "開示資料と決算データをもとに用意した回答です。出典つき。",
    faq: ins?.faq || [], srcLabel, placeholder: "何でも聞いてください", base: { co: id } });
  window.scrollTo(0, 0);
}

// 事業ごとの売上と利益を、同じ並びの横棒で見せる
function segChart(sg, m) {
  if (!sg?.items?.length) return "";
  const hasP = sg.items.some(x => x.profit != null);
  const smax = Math.max(...sg.items.map(x => x.sales)), pmax = Math.max(1, ...sg.items.map(x => x.profit ?? 0));
  const n = x => x.toLocaleString("ja-JP");
  return `<h3>どこで稼いでいるか <span class="muted small">${esc(sg.period)}・${esc(sg.unit)}</span></h3>
    <div class="sgc${hasP ? "" : " nop"}"><div class="seg-h"><span></span><span>売上</span>${hasP ? `<span>${esc(sg.profit_label)}</span><span>利益率</span>` : ""}</div>
    ${sg.items.map(x => `<div class="seg-r"><b>${esc(x.name)}</b>
      <span class="bar"><span class="${m}" style="width:${x.sales / smax * 100}%"></span><i>${n(x.sales)}</i></span>
      ${hasP ? (x.profit == null ? "<span></span><em></em>" : `<span class="bar"><span class="pf" style="width:${Math.max(0, x.profit) / pmax * 100}%"></span><i>${n(x.profit)}</i></span>
      <em>${(x.profit / x.sales * 100).toFixed(1)}%</em>`) : ""}</div>`).join("")}</div>
    ${sg.note ? `<p class="note">${esc(sg.note)}</p>` : ""}`;
}
function regionChart(rg, m) {
  if (!rg?.items?.length) return "";
  const mx = Math.max(...rg.items.map(x => x.value));
  return `<h3>${esc(rg.title)}</h3><div class="sgc reg">${rg.items.map(x => `<div class="seg-r"><b>${esc(x.name)}</b>
    <span class="bar"><span class="${m}" style="width:${x.value / mx * 100}%"></span><i>${x.value.toLocaleString("ja-JP")}${esc(rg.unit)}</i></span><em>${esc(x.note || "")}</em></div>`).join("")}</div>`;
}
function drawNumbers(body, v, ins) {
  const cur = v.currency, U = unitName(cur), A = v.annual, I = v.interim, years = A.map(r => ym(r.end));
  const has = k => A.some(r => r[k] != null);
  const annualRows = [
    ["売上高", "revenue", "m"], ["営業利益", "operating_income", "m"], ["経常利益", "ordinary_income", "m"],
    ["税引前利益", "pretax_income", "m"], ["純利益（親会社株主帰属）", "net_income", "m"],
    ["営業利益率", "op_margin", "p"], ["税引前利益率", "pretax_margin", "p"], ["純利益率", "net_margin", "p"], ["ROE", "roe", "p"],
    ["自己資本比率", "equity_ratio", "p"], ["自己資本（純資産）", "equity", "m"], ["総資産", "total_assets", "m"],
    ["営業CF", "ocf", "m"], ["投資CF", "icf", "m"], ["財務CF", "fcf_ffcf", "m"], ["FCF（営業CF＋投資CF）", "fcf", "m"],
    ["設備投資", "capex", "m"], ["現金同等物", "cash", "m"], ["EPS（基本・分割調整後）", "eps", "n"], ["1株配当（実額）", "dps", "n"], ["従業員数", "employees", "i"],
    ["売上総利益", "gross_profit", "m"], ["売上総利益率", "gross_margin", "p"], ["販管費", "sga", "m"],
    ["研究開発費", "rnd", "m"], ["研究開発費の売上比", "rnd_ratio", "p"], ["長期借入・社債", "debt", "m"],
    ["自社株買い", "buyback", "m"], ["配当の支払い", "dividends_paid", "m"],
    ["発行済株式数", "shares", "i"], ["PER（期末）", "per", "x"], ["配当性向（提出会社単体）", "payout", "p"], ["株主総利回り（TSR）", "tsr", "p"],
    ["最高株価", "price_high", "n"], ["最低株価", "price_low", "n"],
    ["従業員数（単体）", "employees_parent", "i"], ["平均年間給与（単体）", "avg_salary", "y"], ["平均年齢（単体）", "avg_age", "a"],
    ["平均勤続年数（単体）", "avg_tenure", "a"], ["女性管理職比率", "female_mgr", "p"], ["男性の育休取得率", "male_leave", "p"],
    ["男女の賃金差異（女性÷男性）", "pay_gap", "p"],
  ].filter(([, k]) => has(k));
  const cell = (r, k, t) => r[k] == null ? "—" : t === "m" ? money(r[k], cur) : t === "p" ? pct(r[k]) : t === "i" ? num(r[k], 0)
    : t === "y" ? Math.round(r[k] / 1e4).toLocaleString("ja-JP") + "万円" : t === "a" ? r[k].toFixed(1) + "年" : t === "x" ? r[k].toFixed(1) + "倍" : num(r[k]);
  const interimRows = [["売上高", "revenue", "m"], ["営業利益", "operating_income", "m"], ["純利益", "net_income", "m"],
    ["営業利益率", "op_margin", "p"], ["税引前利益率", "pretax_margin", "p"], ["営業CF（期首から累計）", "ocf", "m"]].filter(([, k]) => I.some(r => r[k] != null));
  body.innerHTML = `<h2>数字の流れ</h2>${ins?.numbers ? `<p>${esc(ins.numbers)}</p>` : ""}
    <div class="grid3">
      <div class="mini"><h3>売上と利益（${U}）</h3><div class="chart-box"><canvas id="c1"></canvas></div></div>
      <div class="mini"><h3>収益性（%）</h3><div class="chart-box"><canvas id="c2"></canvas></div></div>
      <div class="mini"><h3>キャッシュフロー（${U}）</h3><div class="chart-box"><canvas id="c3"></canvas></div></div>
    </div>
    <h3>通期（${U}）</h3><div class="tbl-wrap"><table><thead><tr><th>指標</th>${years.map(y => `<th>${y}</th>`).join("")}</tr></thead>
      <tbody>${annualRows.map(([l, k, t]) => `<tr><td>${esc(l)}</td>${A.map(r => `<td>${cell(r, k, t)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
    ${I.length ? `<h3>${v.market === "us" ? "四半期（3か月ごと）" : "期中（期首からの累計）"}</h3>
      ${v.market === "us" ? '<p class="note">第4四半期は「通期 − 第1〜3四半期」で計算した値です。</p>' : ""}
      <div class="tbl-wrap"><table><thead><tr><th>指標</th>${I.map(r => `<th>${ym(r.end)}${v.market === "jp" ? `<br><span class="muted small">${r.months}か月</span>` : ""}</th>`).join("")}</tr></thead>
      <tbody>${interimRows.map(([l, k, t]) => `<tr><td>${esc(l)}</td>${I.map(r => `<td>${cell(r, k, t)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : ""}`;
  if (!window.Chart) return;
  const series = (pairs, type, fmt) => pairs.filter(([, k]) => has(k)).slice(0, 3).map(([l, k], i) => ({
    label: l, data: A.map(r => r[k] == null ? null : fmt(r[k])), type,
    backgroundColor: css(`--s${i + 1}`), borderColor: css(`--s${i + 1}`), borderWidth: type === "line" ? 2 : 0,
    borderRadius: 4, pointRadius: 4, pointHoverRadius: 6, spanGaps: true, maxBarThickness: 26 }));
  const m = x => Math.round(x / scale(cur));
  const tipM = c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toLocaleString("ja-JP")}`;
  const tipP = c => `${c.dataset.label}: ${c.parsed.y == null ? "—" : c.parsed.y.toFixed(1) + "%"}`;
  const mk = (el, type, ds, tick, tip) => {
    if (!ds.length) { el.closest(".mini").remove(); return; }
    const o = baseOptions(tick); o.plugins.tooltip = { callbacks: { label: tip } };
    charts.push(new Chart(el, { type, data: { labels: years, datasets: ds }, options: o }));
  };
  mk($("#c1"), "bar", series([["売上高", "revenue"], ["営業利益", "operating_income"], ["純利益", "net_income"]], "bar", m), v => v.toLocaleString("ja-JP"), tipM);
  mk($("#c2"), "line", series([["税引前利益率", "pretax_margin"], ["営業利益率", "op_margin"], ["ROE", "roe"]], "line", x => +(x * 100).toFixed(2)), v => v + "%", tipP);
  mk($("#c3"), "bar", series([["営業CF", "ocf"], ["投資CF", "icf"], ["FCF", "fcf"]], "bar", m), v => v.toLocaleString("ja-JP"), tipM);
}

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

// ================================================================ 自動の特徴（38社以外。数字と原文から機械的に作る）
let PRICES;
// n: 自己株式を除く株式数（日本。scripts/fetch.py の cap_shares()）
const loadPrices = async () => PRICES ??= await Promise.all([getJSON("data/u/prices.json"), getJSON("data/u/shares.json")]).then(([P, S]) => ({ p: {}, ...P, n: S?.n || {} }));
// いつの株価か。日本は有報から計算した決算期末の値（scripts/jp_px.py）、米国は SEC のデータにある日の終値
const priceWhen = (date, market, how) => market === "jp" ? ym(date) + (how === "mid" ? "期の高値と安値の間" : "期末") : date;
// 株価から PER と時価総額（概算）。米国上場の外国企業は株価と決算の通貨が違うので出さない
function valuation(v, P) {
  const pr = P?.p?.[v.id]; if (!pr) return null;
  let a = [...(v.annual || [])].reverse().find(r => r.eps != null && r.net_income != null);
  if (a && pr[3] && a.end === pr[1]) a = { ...a, eps: pr[3] }; // 日本: 株価を出すのに使った有報の1株利益にそろえる
  // 米国上場の外国企業（ADR が多く、1株が原株の何株分かが会社ごとに違う）も出さない。scripts/fetch.py の market_cap() と同じ考え方
  const same = v.market === "jp" ? v.currency === "JPY" : v.currency === "USD" && !v.country && v.accounting !== "IFRS";
  if (!a || !same) return { price: pr[0], date: pr[1], how: pr[2], cur: v.market === "jp" ? "JPY" : "USD" };
  // 株式数は EPS と同じ期（無ければ1年以内）のものだけ使う。古い値しかなければ 純利益 ÷ EPS で代える
  const near = r => r.shares && Math.abs(new Date(r.end) - new Date(a.end)) <= 400 * 864e5;
  const sh = [...(v.annual || [])].reverse().find(near)?.shares;
  const implied = a.eps ? a.net_income / a.eps : null;
  const net = P.n?.[v.id];
  let shares = net || sh || implied;
  if (!net && sh && implied > 0) {
    // 期末のあとに株式分割があると、EPS は分割後・株式数は分割前になる。倍率が分割らしければ株式数を合わせる
    const k = splitFactor(implied / sh);
    if (k && v.market === "jp") shares = sh * k;
    else if (k || implied / sh < 0.45 || implied / sh > 1.6) {
      // 日本: EPS と株式数がかみ合わない（開示の誤りなど）。どちらが正しいか分からないので出さない
      // 米国: 株式数の単位違いが多いので 純利益 ÷ EPS を使う
      if (v.market === "jp") return { price: pr[0], date: pr[1], how: pr[2], cur: v.currency, mismatch: true };
      shares = implied;
    }
  }
  let cap = shares > 0 ? pr[0] * shares : null;
  const eq = [...(v.annual || [])].reverse().find(r => r.equity != null)?.equity;
  // 純資産の0.02倍未満・200倍超は、株式併合・分割の取り違えの可能性が高いので出さない
  if (cap != null && eq > 0 && !(cap / eq >= 0.02 && cap / eq <= 200)) return { price: pr[0], date: pr[1], how: pr[2], cur: v.currency, mismatch: true };
  return { price: pr[0], date: pr[1], how: pr[2], cur: v.currency, per: a.eps > 0 ? pr[0] / a.eps : null, cap,
    equity: eq, pbr: cap != null && eq > 0 ? cap / eq : null };
}
const SPLITS = [...[2, 3, 4, 5, 10, 20, 25, 50, 100, 1000].flatMap(f => [f, 1 / f]), 6, 15]; // scripts/fetch.py の _SPLITS と同じ
// 純利益 ÷ EPS（期中平均・自己株式を除く）は発行済株式数より少し小さくなるので、下側を広めに見る
function splitFactor(x) {
  if (!(x > 0)) return null;
  for (const f of SPLITS) if (x / f >= 0.8 && x / f <= 1.07) return f;
  return null;
}
const priceTxt = (x, cur) => cur === "JPY" ? Math.round(x).toLocaleString("ja-JP") + "円" : cur === "TWD" ? x.toLocaleString("ja-JP") + "台湾ドル" : "$" + x.toLocaleString("en-US", { maximumFractionDigits: 2 });
const capTxt = (x, cur) => moneyU(x, cur);
const voteTxt = p => p.vote != null ? ` ${p.vote}% ` : "過半"; // 親会社の議決権（有報に割合が書かれていないことがある）

// ================================================================ すぐ分かる基本（過去5年の利益・株主構成と買収されやすさ・配当性向）
// 米国の大株主（Form 13F）。SEC の届出名は全部大文字なので、読みやすい形に直す
const US_HOLD_SRC = "https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets";
const US_HOLDER_JA = [[/^BLACKROCK/i, "ブラックロック"], [/^VANGUARD/i, "バンガード"], [/^STATE STREET/i, "ステート・ストリート"], [/^FMR\b/i, "フィデリティ（FMR）"], [/^BERKSHIRE HATHAWAY/i, "バークシャー・ハサウェイ"],
  [/^JPMORGAN CHASE/i, "JPモルガン・チェース"], [/^(PRICE T ROWE|T\.? ROWE PRICE)/i, "ティー・ロウ・プライス"], [/^GOLDMAN SACHS/i, "ゴールドマン・サックス"], [/^MORGAN STANLEY/i, "モルガン・スタンレー"], [/^BANK OF AMERICA/i, "バンク・オブ・アメリカ"], [/^NORGES BANK/i, "ノルウェー中央銀行（政府年金基金）"]];
const usHolder = s => { const ja = US_HOLDER_JA.find(([r]) => r.test(s)); s = s.replace(/&amp;/g, "&").replace(/\s*\/[A-Z]{2,3}\/?\s*$/i, "").trim();
  if (ja && ja[1] !== "バンガード" && ja[1] !== "ティー・ロウ・プライス") return ja[1];
  for (let k = 0; k < 2; k++) s = s.replace(/[,\s]+(INC|LLC|L\.L\.C|LP|L\.P|LTD|CORP|PLC|LLP|N\.A)\.?$/i, "");
  return s.replace(/[A-Z][A-Z']+/g, w => /^(LSV|UBS|FMR|JP|AQR|BNP|HSBC|SEI|TIAA|RBC|BMO|CI|DFA|AXA|APG|ING|USA|US|II|III|IV|HG|ETF|FIL|PNC|TCW|GMO|EARNEST|CIBC)$/.test(w) ? w : w === "OF" ? "of" : w[0] + w.slice(1).toLowerCase()); };
const usMoves = h => (h.moves || []).map(m => `<li>${esc(usHolder(m.name))}: ${pct(m.before)} → <b>${pct(m.after)}</b>（${m.before === 0 ? "新しく登場" : m.after === 0 ? "すべて手放した" : m.after > m.before ? "買い増し" : "減らした"}）</li>`).join("");
const usHoldList = (h, k) => `<ol class="qhold">${h.shareholders.slice(0, k).map(x => `<li><span>${esc(usHolder(x.name))}${x.act ? `<em class="act">物言う株主</em>` : ""}</span><b>${pct(x.ratio)}</b></li>`).join("")}</ol>`;
const usHoldNote = h => `<p class="note">${esc(h.period)}時点の、機関投資家の保有届出（<a href="${US_HOLD_SRC}" target="_blank" rel="noopener">SEC Form 13F</a>）から機械的に集計しました。創業者・役員・事業会社の持ち株は載らないため、買収されやすさの点数は出していません。${h.prev ? `増減は ${esc(h.prev)} との比較です。片方の時点にしか届出が無い運用会社や、届け出る範囲が変わった運用会社は比べていません。` : ""}</p>`;
function usHoldersCard(h) {
  const sum = h.shareholders.reduce((s, x) => s + x.ratio, 0);
  $("#q-holders").innerHTML = `<h3>大株主（機関投資家）</h3>${h.acts?.length ? `<p class="qflags"><span class="hi">物言う株主あり</span></p>` : ""}
    <p class="qsub">上位${h.shareholders.length}社で ${pct(sum)}、届け出た${h.n.toLocaleString()}社の合計で ${pct(h.total)}${h.total > 1 ? "（貸し株などで100%を超えることがあります）" : ""}</p>
    ${h.total < 0.5 ? `<p class="qsub">機関投資家の合計が半分に届きません。創業者・親会社・海外の株主など、この届出に載らない株主が多く持っていると考えられます。</p>` : ""}${usHoldList(h, 5)}${h.acts?.length || h.moves?.length ? `<ul class="qwhy">${h.acts?.length ? `<li><b>物言う株主として知られるファンド</b>がいます（${h.acts.map(a => `${esc(a.label)} ${pct(a.ratio)}`).join("、")}）。</li>` : ""}${usMoves(h)}</ul>` : ""}${usHoldNote(h)}`;
}
// 2026-12-21 要望。数字は決算（v.annual）、株主は有報の「大株主の状況」「関係会社の状況」（data/u/rel/）から
async function quickPanel(v, val, id) {
  const box = $("#co-quick"); if (!box) return;
  const cur = v.currency, A = (v.annual || []).slice(-5);
  const opOf = r => r.operating_income ?? r.pretax_income ?? null;
  const opL = A.some(r => r.operating_income != null) ? "営業利益" : "税引前利益";
  // 0) 過去5年の売上（伸びているか）
  const cg = (rs, f) => { const a = rs[0], b = rs.at(-1), y = a && b ? (new Date(b.end) - new Date(a.end)) / 3.156e10 : 0;
    return a && b && a !== b && f(a) > 0 && f(b) > 0 && y >= 0.9 ? Math.pow(f(b) / f(a), 1 / y) - 1 : null; };
  const rv = A.filter(r => r.revenue != null), rmx = Math.max(1, ...rv.map(r => r.revenue));
  const rg = cg(rv, r => r.revenue), ups = rv.slice(1).filter((r, i) => r.revenue > rv[i].revenue).length;
  const verdict = rg == null ? null : rg >= 0.03 && ups >= rv.length - 2 ? ["伸びている", "lo"] : rg >= 0.03 ? ["伸びている（波あり）", "lo"]
    : rg <= -0.02 ? ["減っている", "hi"] : ["横ばい", "mid"];
  const sales = rv.length ? `<div class="qcard"><h3>過去${rv.length}年の売上</h3>
    ${verdict ? `<p class="qbig">売上は <span class="qlvl ${verdict[1]}">${verdict[0]}</span></p>` : ""}
    <div class="qpo">${rv.map((r, i) => `<div><span class="y">${ym(r.end)}期</span><span class="qkb"><i class="op" style="width:${r.revenue / rmx * 100}%"></i></span><b class="${i && r.revenue < rv[i - 1].revenue ? "neg" : ""}">${moneyU(r.revenue, cur)}</b></div>`).join("")}</div>
    ${rg != null ? `<p class="qsum">${rv.length - 1}年で年平均 <b class="${rg >= 0 ? "pos" : "neg"}">${signPct(rg)}</b>（${rv.length - 1}回のうち ${ups}回 前の年より増収）。${rv.at(-1).revenue / rv[0].revenue >= 1 ? `${ym(rv[0].end)}期の ${(rv.at(-1).revenue / rv[0].revenue).toFixed(2)}倍` : `${ym(rv[0].end)}期より ${pct(1 - rv.at(-1).revenue / rv[0].revenue)} 少ない`}です。</p>` : ""}</div>` : "";
  // 1) 過去5年の利益
  const pr = A.filter(r => opOf(r) != null || r.net_income != null);
  const mx = Math.max(1, ...pr.flatMap(r => [Math.abs(opOf(r) || 0), Math.abs(r.net_income || 0)]));
  const bar = (x, k) => x == null ? `<span class="qkb"></span>` : `<span class="qkb"><i class="${k}${x < 0 ? " neg" : ""}" style="width:${Math.abs(x) / mx * 100}%"></i></span>`;
  const first = pr[0], last = pr.at(-1);
  const gr = first && last && first !== last && first.net_income > 0 && last.net_income > 0
    ? Math.pow(last.net_income / first.net_income, 1 / Math.max(1, (new Date(last.end) - new Date(first.end)) / 3.156e10)) - 1 : null;
  const profit = pr.length ? `<div class="qcard"><h3>過去${pr.length}年の利益</h3>
    <div class="qprof">${pr.map(r => `<div><span class="y">${ym(r.end)}期</span>
      ${v.kk && !pr.some(x => opOf(x) != null) ? "" : `<span class="qv">${bar(opOf(r), "op")}<em>${opL} ${moneyU(opOf(r), cur)}</em></span>`}
      <span class="qv">${bar(r.net_income, "ni")}<em>純利益 ${moneyU(r.net_income, cur)}</em></span></div>`).join("")}</div>
    ${gr != null ? `<p class="qsum">純利益は${pr.length - 1}年で年平均 <b class="${gr >= 0 ? "pos" : "neg"}">${signPct(gr)}</b>${pr.some(r => r.net_income < 0) ? "（赤字の年あり）" : ""}</p>` : ""}</div>` : "";

  // 2) 配当性向（開示値。無ければ 1株配当 ÷ 1株利益）
  // 連結の配当性向 = 1株配当 ÷ 連結の1株利益。有報の「配当性向」は提出会社（持株会社なら単体）の数字なので、計算できないときだけ使う
  const po = payoutOf;
  const D = A.filter(r => po(r) != null || r.dps != null), dl = D.at(-1);
  const dpsTxt = x => x == null ? "—" : cur === "JPY" ? x.toLocaleString("ja-JP", { maximumFractionDigits: 2 }) + "円" : x.toFixed(2) + (cur === "USD" ? "ドル" : cur);
  const yld = dl?.dps != null && val?.price && val.cur === cur ? dpsOf(dl) / val.price : null;
  const payout = v.kk ? "" : `<div class="qcard"><h3>配当性向</h3>${dl ? `
    <p class="qbig">${po(dl) != null ? pct(po(dl)) : "—"}<small>${ym(dl.end)}期</small></p>
    <p class="qsub">1株配当 ${dpsTxt(dpsOf(dl))}${dl.dps_adj != null ? `（実額 ${dpsTxt(dl.dps)}を、株式分割後の株数に直した値）` : ""}${yld != null ? `・配当利回り ${pct(yld)}（${priceWhen(val.date, v.market, val.how)}の株価）` : ""}</p>
    <div class="qpo">${D.map(r => `<div><span class="y">${ym(r.end)}</span><span class="qkb"><i class="po" style="width:${Math.min(1, Math.max(0, po(r) ?? 0)) * 100}%"></i></span><b>${po(r) != null ? pct(po(r)) : "—"}</b></div>`).join("")}</div>
    <p class="note">配当性向 = 1株配当 ÷ 連結の1株利益。株式分割があった年は、分割後の株数にそろえています（有報の配当性向は持株会社だと単体の数字なので使っていません）。${po(dl) > 1 ? "100%を超える年は、利益より多く配当しています。" : po(dl) != null && po(dl) < 0.1 && dl.net_income > 0 ? "10%未満と低く、増配・自社株買いを求める株主（ファンド）の提案を受けやすい水準です。" : ""}</p>`
    : `<p class="muted small">配当のデータがありません（無配、または開示から取り出せていません）。</p>`}</div>`;

  box.innerHTML = `<h2 class="h-sm">すぐ分かる基本</h2><div class="qgrid">${sales}${profit}<div class="qcard" id="q-holders"><h3>株主構成と買収されやすさ</h3><p class="muted small">読み込み中…</p></div>${payout}<div class="qcard qwide" id="q-ma"><h3>買収するなら（ファンドを使わないやり方）</h3><p class="muted small">読み込み中…</p></div></div>`;

  // 3) 株主構成と買収されやすさ（目安）。分類と点数は scripts/holders.py が一覧用の要約（data/u/sector/）に入れたもの
  const UI = await loadUni(), sec = UI?.companies.find(r => r[0] === id)?.[4];
  if (v.market === "us") { const h = await getJSON(`data/u/holders/${encodeURIComponent(id)}.json`); if (h) usHoldersCard(h); }
  const [R, S] = v.market === "jp" ? await Promise.all([getJSON(`data/u/rel/${encodeURIComponent(id)}.json`), sec ? getJSON(`data/u/sector/${sec}.json`) : null]) : [null, null];
  const row = (v.unlisted ? (await loadUnl()).byId[id] : S?.companies.find(x => x.id === id)) || {};
  const H = R?.shareholders || [], F = row.funds || [];
  const hn = s => nfk(s).replace(/\(常任代理人[^)]*\)?/g, "").replace(/株式会社|㈱/g, "").trim();
  const fundOf = h => { const n = nfk(h.name).toUpperCase().replace(/\(常任代理人[^)]*\)?/g, "").trim(); return F.find(f => n.startsWith(nfk(f[0]).slice(0, 20))); };
  const parent = (R?.affiliates || []).find(x => x.kind === "parent"), rel = (R?.affiliates || []).find(x => x.kind === "other_related");
  const actR = F.filter(f => f[2]).reduce((x, f) => x + f[1], 0);
  const pbr = val?.pbr, cashRow = [...(v.annual || [])].reverse().find(r => r.cash != null);
  const cashR = cashRow?.cash != null && val?.cap && val.cur === cur ? cashRow.cash / val.cap : null;
  const po0 = dl ? po(dl) : null, sc = row.takeover;
  const lvl = sc == null ? null : sc < 35 ? ["低い", "lo"] : sc < 60 ? ["ふつう", "mid"] : ["高め", "hi"];
  const why = [], top = H[0];
  if (parent) why.push(`親会社（${esc(nfk(parent.name))}）が議決権の${voteTxt(parent)}を持つ子会社です。外部からの買収は親会社が手放さない限り起きにくく、逆に親会社による完全子会社化（TOB）はありえます。`);
  else if (H.length) {
    if ((top?.ratio || 0) >= 1 / 3 && top.kind !== "trust" && !fundOf(top)) why.push(`筆頭株主の ${esc(hn(top.name))} が ${pct(top.ratio)} を持ち、株主総会の特別決議を否決できる（3分の1超）水準です。`);
    else if (rel) {
      // 有報の「関係会社の状況」に議決権の割合が無い会社は、大株主の一覧の持ち株の割合で代える
      const h = rel.vote == null ? H.find(h => hn(h.name) === hn(rel.name)) : null;
      const has = rel.vote != null ? `議決権の ${rel.vote}%` : h?.ratio != null ? `株の ${pct(h.ratio)}` : "";
      why.push(`${esc(nfk(rel.name))} ${has ? `が${has} を持つ` : "は"}「その他の関係会社」です。`);
    }
    if (row.stable != null) why.push(row.stable >= 0.5 ? `事業会社・創業家・持株会など売買しにくい「安定株主」が上位10名で ${pct(row.stable)} あり、買収を防ぎやすい構成です。`
      : row.dispersed ? `安定株主が少なく（上位10名で ${pct(row.stable)}）、${row.top10 < 0.3 ? `上位10名を合わせても ${pct(row.top10)} しかない、` : ""}株主が散らばった会社です。まとまった株を買い集めれば発言力を持ちやすくなります。`
      : `上位10名のうち、安定株主は ${pct(row.stable)}、信託銀行など機関投資家の名義は ${pct(row.inst || 0)} です。`);
  }
  if (R?.updates?.length) why.unshift(...R.updates.map(u => `有報のあとに大株主が変わりました: ${esc(hn(u.name))} ${pct(u.before)} → ${pct(u.after)}（${esc(u.date.replace(/-0?/, "年"))}月、<a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(u.src)}</a>）。この変化を反映して計算しています。`));
  if (F.length) why.push(`${actR > 0 ? "<b>物言う株主として知られるファンド</b>" : "ファンド・投資会社"}が大株主にいます（${F.map(f => `${esc(hn(f[0]))} ${pct(f[1])}`).join("、")}）。${actR > 0 ? "増配・自社株買いや経営改革の提案、株の買い増しが起きやすい状態です。" : ""}`);
  if (po0 != null && row.low_payout) why.push(`配当性向が ${pct(po0)} と低く、利益を株主にあまり回していません。「株主に寄り添う」増配・自社株買いの提案でファンドが入り込む余地があります。`);
  if (pbr != null) why.push(pbr < 1 ? `PBR ${pbr.toFixed(2)}倍で、純資産より安く評価されています（買い手から見ると割安）。` : `PBR ${pbr.toFixed(2)}倍。`);
  if (cashR != null && cashR >= 0.3) why.push(`手元の現金が時価総額の ${pct(cashR)} あり、買い手にとって魅力になりえます。`);
  const capY = val?.cap != null ? toYen(val.cap, val.cur) : null;
  if (capY >= 1e12) why.push(`時価総額が ${moneyIn(val.cap, val.cur, "JPY")} と大きく、買収には巨額の資金が要ります。`);
  const segs = [["stable", "安定株主（会社・個人・持株会など）", row.stable], ["fund", "ファンド・投資会社", (row.fund || 0) - actR], ["activist", "物言う株主", actR],
    ["trust", "信託・保管銀行の名義（機関投資家）", row.inst]].filter(x => x[2] > 0.0005);
  const flags = [row.activist && `<span class="hi">物言う株主あり</span>`, row.fund >= 0.05 && !row.activist && `<span class="mid">ファンド ${pct(row.fund)}</span>`,
    row.dispersed && `<span class="mid">株主が散らばっている</span>`, row.low_payout && `<span class="mid">配当性向が低い</span>`].filter(Boolean);
  const top10 = row.top10 ?? H.reduce((a, h) => a + (h.ratio || 0), 0);
  if (!(v.market === "us" && $("#q-holders .qhold"))) $("#q-holders").innerHTML = `<h3>株主構成と買収されやすさ</h3>${lvl ? `<p class="qbig">買収されやすさ <span class="qlvl ${lvl[1]}">${lvl[0]}</span><small>${sc}点／100</small></p>` : ""}
    ${flags.length ? `<p class="qflags">${flags.join("")}</p>` : ""}
    ${H.length ? `<div class="qstack" title="上位10名の大株主の持ち株の割合">${segs.map(([k, l, x]) => `<i class="k-${k}" style="width:${x * 100}%" title="${esc(l)} ${pct(x)}"></i>`).join("")}</div>
      <p class="qleg">${segs.map(([k, l, x]) => `<span><i class="k-${k}"></i>${esc(l)} ${pct(x)}</span>`).join("")}<span><i></i>上位10名の外 ${pct(Math.max(0, 1 - top10))}</span></p>
      <ol class="qhold">${H.slice(0, 5).map(h => { const f = fundOf(h); return `<li><span>${esc(hn(h.name))}${f ? `<em class="${f[2] ? "act" : "fd"}">${f[2] ? "物言う株主" : "ファンド"}</em>` : ""}</span><b>${pct(h.ratio)}</b></li>`; }).join("")}</ol>`
      : `<p class="muted small">${v.market === "us" ? "米国の年次報告書（10-K）には大株主の一覧がないため、株主構成と買収されやすさは出せません。" : `${v.kk ? "決算公告には株主が載らないため、株主構成は分かりません。" : "大株主の一覧を取り出せていません。"}`}</p>`}
    ${why.length ? `<ul class="qwhy">${why.map(w => `<li>${w}</li>`).join("")}</ul>` : ""}
    ${v.kk ? "" : `<p class="note">${v.unlisted ? "有報の大株主の一覧です。非上場なので、買収されやすさの点数は出していません。" : "大株主の顔ぶれ・PBR・配当性向・時価総額から機械的に出した目安です。"}「物言う株主」は報道で知られるファンド名との照合で、漏れや当てはまらない場合があります。持ち合いや買収防衛策、経営陣の方針は考えていません。投資の判断にはお使いにならないでください。${R?.url ? ` <a href="${esc(R.url)}" target="_blank" rel="noopener">有報の原文</a>（提出 ${esc(R.filed || "")}）` : ""}</p>`}
    ${v.market === "jp" && v.sector ? `<p class="chips"><button type="button" class="chip" data-q="${esc(`物言う株主が入っている${v.sector_name}の会社は？`)}">同じ業種で物言う株主がいる会社</button><button type="button" class="chip" data-q="${esc(`買収されやすい${v.sector_name}の会社は？`)}">同じ業種で買収されやすい会社</button></p>` : ""}`;
  // 4) 買収するなら（ファンドを使わないやり方）
  const seg = await getJSON(`data/u/seg/${encodeURIComponent(id)}.json`);
  const ma = $("#q-ma");
  if (ma) ma.innerHTML = `<h3>買収するなら（ファンドを使わないやり方）</h3>${maHtml(maPlan(v, row, R, val, seg))}${v.unlisted && row.est_cap == null ? "" : `<p class="qa-more"><a href="#ma=${esc(id)}">買い手候補・買収先候補・金額の試算を見る →</a></p>`}`;
  $$("#q-holders [data-q]").forEach(b => b.onclick = () => {
    const box = $("#co-ask"), inp = box?.querySelector("input,textarea");
    if (inp) { inp.value = b.dataset.q; box.querySelector("form")?.requestSubmit(); box.scrollIntoView({ behavior: "smooth" }); }
  });
}

// ================================================================ 買収するなら（ファンドを使わないやり方の提案）
// 2026-12-21 要望「ファンドを使わず買収する方法とか M&A の方法を提案してほしい」。株主構成・親会社・PBR・現金・規模から、決まった手順で向き不向きを出す。
// 会社ページ（quickPanel）と質問欄「〇〇を買収するには？」（ask.js の tMA）で同じものを使う。
// v: 決算, row: 一覧用の要約（scripts/holders.py の stable/fund/takeover…）, R: 大株主・関係会社, val: valuation(), seg: 事業セグメント
const MA_PREM = 0.3; // 株価への上乗せの目安。大和総研の集計（2026年4〜9月に始まった TOB、発表前日比）の平均 24〜34% から
function maPlan(v, row, R, val, seg) {
  if (v.market !== "jp") return maPlanUS(v, val, seg); // ma.js
  if (v.unlisted) return maPlanUnl(v, row || {}, R, seg);
  row ||= {};
  const H = R?.shareholders || [], cur = v.currency;
  const nmH = s => nfk(s).replace(/\(常任代理人[^)]*\)?/g, "").replace(/株式会社|㈱/g, "").trim();
  const parent = (R?.affiliates || []).find(x => x.kind === "parent"), other = (R?.affiliates || []).find(x => x.kind === "other_related");
  const blocks = H.filter(h => h.kind !== "trust" && h.ratio >= 0.05).slice(0, 3), blockR = blocks.reduce((a, h) => a + h.ratio, 0);
  const family = H.filter(h => h.kind === "person").reduce((a, h) => a + h.ratio, 0);
  const cap = val?.cap, capY = cap != null ? toYen(cap, val.cur) : null, pbr = val?.pbr;
  const cashRow = [...(v.annual || [])].reverse().find(r => r.cash != null);
  const cashR = cashRow?.cash != null && cap && val.cur === cur ? cashRow.cash / cap : null;
  const segN = (seg?.items || []).filter(x => x.sales > 0).length;
  const yen = x => x == null ? "—" : moneyIn(x, val?.cur || cur, "JPY");
  const M = [];
  const add = (key, fit, name, how, why, care) => M.push({ key, fit, name, how, why: why.filter(Boolean), care });
  if (parent) add("parent", 3, "親会社から株を買い取る（親会社との交渉）", `親会社（${nmH(parent.name)}）が議決権の${voteTxt(parent)}を持っています。親会社が売ると決めれば、その株をまとめて買い、残りは公開買付け（TOB）で買う形になります。`,
    ["親会社が首を縦に振れば、ほぼ確実に支配権を得られます", cap != null && parent.vote ? `親会社の持ち分だけなら約 ${yen(cap * parent.vote / 100 * (1 + MA_PREM))}（株価に3割上乗せ）` : ""],
    "親会社の事業の組み替え（カーブアウト）の時期を待つ必要があります。少数株主の保護のため、特別委員会や公正な価格が求められます。");
  const fundBlock = blocks.some(h => (row.funds || []).some(f => nfk(h.name).toUpperCase().startsWith(nfk(f[0]).slice(0, 15))));
  if (!parent && blocks.length && (blockR >= 0.15 || fundBlock)) add("block", blockR >= 0.15 ? 3 : 2, "大株主からまとめて買い取る（相対取得）", `${blocks.map(h => `${nmH(h.name)}（${pct(h.ratio)}）`).join("、")} と直接交渉して株を譲り受けます。`,
    [blockR >= 0.15 ? `上位の大株主だけで ${pct(blockR)} あり、相手が少ないので話をまとめやすい` : "", fundBlock ? "大株主のファンドは、いずれ株の売り先を探すことが多く、まとまった株を譲り受ける交渉の入り口になります" : ""],
    "取得後の持ち株が30%を超える買い方は、原則として公開買付け（TOB）が必要です（2026年5月から市場での買い付けも対象）。");
  if (!parent && (row.stable >= 0.4 || family >= 0.1)) add("step", row.stable >= 0.5 ? 3 : 2, "資本業務提携から始めて、段階的に買い増す", "まず10〜20%を持ち合う・引き受ける形で提携し、共同事業の実績を作ってから過半数・完全子会社化へ進みます。",
    [row.stable != null ? `事業会社・創業家・持株会など安定株主が上位10名で ${pct(row.stable)} あり、いきなりの買収には賛成を得にくい` : "", family >= 0.1 ? `創業家など個人の大株主が ${pct(family)} あり、関係づくりが先` : ""],
    "時間がかかり、途中で他社が割り込むこともあります。第三者割当増資で株を引き受ける場合は既存株主の持ち分が薄まるため、相手の取締役会の賛同が前提です。");
  if (!parent) add("tob", capY != null && capY < 3e11 ? 3 : 2, "友好的な公開買付け（現金のTOB）", "相手の取締役会の賛同を得て、市場の株価に上乗せ（プレミアム。最近の日本の平均は2〜3割台）した価格で全株主から買います。",
    [capY != null ? `過半数なら約 ${yen(cap * 0.5 * (1 + MA_PREM))}、全株なら約 ${yen(cap * (1 + MA_PREM))}（3割上乗せの目安）` : "", pbr != null && pbr < 1 ? `PBR ${pbr.toFixed(2)}倍で純資産より安く、買う側から見て割安` : "", row.dispersed ? "株主が散らばっていて、TOBに応じる株主を集めやすい" : ""],
    "賛同が得られないまま進めると「同意なき買収」になり、買収防衛策や対抗する買い手（ホワイトナイト）を招きます。経産省の「企業買収における行動指針」（2023年）に沿った進め方が求められます。");
  if (!parent && capY != null && capY >= 3e11) add("stock", capY >= 1e12 ? 3 : 2, "自社の株を対価にする（株式交換・株式対価TOB）", "現金の代わりに買い手の株を相手の株主に渡して買います。上場会社どうしの統合でよく使われます。",
    [`時価総額が ${yen(cap)} と大きく、現金だけで買うと資金の負担が重い`, "買い手が上場会社であることが前提"],
    "相手の株主が買い手の株を持つことになるので、買い手の株価や株主構成も変わります。株主総会の特別決議が必要な場合があります。");
  if (!parent && pbr != null && pbr < 1 && (cashR ?? 0) >= 0.2) add("mbo", 2, "経営陣と組む（MBO を支援・銀行融資を使った買収）", "相手の経営陣が自分たちで会社を買い取る（MBO）のを、事業会社が出資や事業面で支え、のちに提携や子会社化につなげます。資金は銀行融資で賄い、ファンドは使いません。",
    [`手元の現金が時価総額の ${pct(cashR)} あり、買収後にその現金や資産を返済に回しやすい`, `PBR ${pbr.toFixed(2)}倍と割安`],
    "経営陣と株主の利益がぶつかる取引なので、特別委員会・第三者の株価算定・十分な情報開示が欠かせません。");
  if (capY != null && (capY >= 1e12 || segN >= 3)) add("carve", capY >= 1e12 ? 3 : 2, "欲しい事業・子会社だけ買う（事業譲渡・会社分割）", "会社全体ではなく、必要な事業部門や子会社だけを切り出して買います。",
    [capY >= 1e12 ? `会社全体は ${yen(cap)} と大きく、丸ごと買うより現実的` : "", segN >= 3 ? `事業が ${segN} つに分かれていて、切り出しやすい事業がありえる` : ""],
    "相手が事業の組み替えを考えているときが好機です。中計で「非中核」とされた事業が候補になります。");
  M.sort((a, b) => b.fit - a.fit);
  return { methods: M, cap, capY,
    caution: "市場で黙って買い集める方法は、5%を超えると大量保有報告で公になり、30%を超える買い付けは原則TOBが必要なため、おすすめしません。" };
}
function maHtml(P) {
  if (!P.methods.length) return `<p class="muted small">提案に使える株主・株価のデータがありません。</p>`;
  const mk = f => f >= 3 ? ["◎", "向いている"] : f === 2 ? ["○", "選択肢"] : ["△", "条件つき"];
  return `<ol class="ma">${P.methods.map(m => `<li><p class="ma-h"><span class="ma-fit f${m.fit}" title="${mk(m.fit)[1]}">${mk(m.fit)[0]}</span><b>${esc(m.name)}</b></p>
    <p>${esc(m.how)}</p>${m.why.length ? `<ul>${m.why.map(w => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}<p class="ma-care">注意: ${esc(m.care)}</p></li>`).join("")}</ol>
    <p class="note">${esc(P.caution)} いずれもファンドを使わない、事業会社が買い手になるやり方です。株主構成・PBR・現金・規模から機械的に並べた提案で、実際には相手の意向や買収防衛策、独占禁止法の審査、税務を専門家と確認してください。投資や取引の判断にはお使いにならないでください。</p>`;
}

// 重要技術タブ（data/deep/<id>.json の tech。特許・会社の発表・有報で裏づけた技術を Claude が手で整理）
function techTab(d, v) {
  const T = d.tech, n = short(v.name);
  const ev = e => `<li><span class="tev-k">${esc(e.kind || "")}</span>${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.label)}</a>` : esc(e.label)}${e.date ? ` <span class="muted small">${esc(e.date)}</span>` : ""}</li>`;
  let h = T.summary ? `<p class="plan-head">${esc(T.summary)}</p>` : "";
  if (T.items?.length) h += `<div class="techs">${T.items.map(x => `<section class="tech">
    <h3>${esc(x.name)}${x.stage ? ` <span class="st">${esc(x.stage)}</span>` : ""}</h3>
    ${x.area ? `<p class="muted small">${esc(x.area)}${x.who ? `・${esc(x.who)}` : ""}</p>` : ""}
    <p>${esc(x.what || "")}</p>${x.why ? `<p class="tech-why"><b>なぜ大事か</b> ${esc(x.why)}</p>` : ""}
    ${x.evidence?.length ? `<ul class="tev">${x.evidence.map(ev).join("")}</ul>` : ""}</section>`).join("")}</div>`;
  if (T.patents?.length) h += `<h2>特許の数</h2><div class="tbl-wrap"><table class="plan-tbl"><thead><tr><th>出願人</th><th>年</th><th>特許になった件数</th><th>出願が公開された件数</th></tr></thead><tbody>${T.patents.map(p => `<tr><td>${esc(p.holder)}</td><td>${esc(p.year)}</td><td>${esc(p.granted ?? "—")}</td><td>${esc(p.published ?? "—")}</td></tr>`).join("")}</tbody></table></div>${T.patents_note ? `<p class="note">${esc(T.patents_note)}</p>` : ""}`;
  if (T.rnd?.length) h += `<h2>研究開発のお金</h2><div class="facts">${T.rnd.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}</em></div>`).join("")}</div>`;
  if (T.src?.length) h += `<p class="note">出典</p><ul class="src">${T.src.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a></li>`).join("")}</ul>`;
  h += `<p class="chips lm-ask"><span class="muted small">質問欄で深掘り</span><button type="button" class="chip" data-ask="${esc(n)}の特許は？">重要技術と特許</button><button type="button" class="chip" data-ask="${esc(n)}の中計は？">中計の進み具合</button></p>`;
  h += `<p class="note">特許公報・会社の発表・${v.market === "us" ? "年次報告書（10-K）" : "有価証券報告書"}・報道を Claude が ${esc(T.read || d.read || "")} に読んで手で整理しました。特許があることは、その技術が売上になっていることを意味しません。${esc(T.caveat || "")}</p>`;
  return h;
}

// 中計・DX戦略タブ（data/deep/<id>.json。会社サイト・適時開示・有報を Claude が読んで手で整理）
function planTab(d, v) {
  const P = d.plan, X = d.dx, srcs = ss => (ss || []).length ? `<ul class="src">${ss.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a></li>`).join("")}</ul>` : "";
  const stCls = s => /達成|超過/.test(s || "") ? "ok" : /未達/.test(s || "") ? "ng" : "";
  const n = short(v.name);
  let h = d.headline ? `<p class="plan-head">${esc(d.headline)}</p>` : "";
  if (d.pillars?.length) h += `<h2>事業の柱</h2><div class="pillars">${d.pillars.map(p => `<div><b>${esc(p.name)}</b><span>${esc(p.detail)}</span></div>`).join("")}</div>`;
  if (P) {
    h += `<h2>中期経営計画</h2><p><b>${esc(P.name)}</b><br><span class="muted small">${esc(P.period || "")}${P.status ? `・${esc(P.status)}` : ""}</span></p><p>${esc(P.summary || "")}</p>`;
    if (P.targets?.length) h += `<h3>目標と今の実績</h3><div class="tbl-wrap"><table class="plan-tbl"><thead><tr><th>項目</th><th>目標</th><th>今の実績</th><th>状況</th></tr></thead><tbody>${P.targets.map(t =>
      `<tr><td>${esc(t.label)}</td><td><b>${esc(t.target)}</b></td><td>${t.actual ? `${esc(t.actual)}<br><span class="muted small">${esc(t.actual_when || "")}</span>` : '<span class="muted">—</span>'}</td><td><span class="st ${stCls(t.status)}">${esc(t.status || "")}</span>${t.note ? `${t.status ? "<br>" : ""}<span class="muted small">${esc(t.note)}</span>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
    if (P.policies?.length) h += `<h3>重点施策</h3><ul class="points">${P.policies.map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail || "")}</span></li>`).join("")}</ul>`;
    if (P.invest?.length) h += `<h3>お金の使い道（投資計画）</h3><div class="facts">${P.invest.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}</em></div>`).join("")}</div>`;
    if (P.returns) h += `<p><b>株主還元:</b> ${esc(P.returns)}</p>`;
    if (P.review?.items?.length) h += `<details><summary>${esc(P.review.name)}</summary><div class="tbl-wrap"><table class="plan-tbl"><thead><tr><th>項目</th><th>目標</th><th>実績</th></tr></thead><tbody>${P.review.items.map(t => `<tr><td>${esc(t.label)}</td><td>${esc(t.target)}</td><td>${esc(t.actual)}</td></tr>`).join("")}</tbody></table></div></details>`;
    h += `<p class="note">出典</p>${srcs(P.src)}`;
  } else h += `<h2>中期経営計画</h2><p class="muted">${esc(d.no_plan || "中期経営計画は公表されていないか、まだ読み取れていません。")}</p>`;
  if (X) {
    h += `<h2>DX戦略${X.name ? ` <span class="muted small">「${esc(X.name)}」</span>` : ""}</h2><p>${esc(X.summary || "")}</p>`;
    if (X.points?.length) h += `<ul class="points">${X.points.map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail || "")}</span></li>`).join("")}</ul>`;
    if (X.kpis?.length) h += `<h3>DXの数字</h3><div class="facts">${X.kpis.map(f => `<div><span>${esc(f.label)}</span><b>${esc(f.value)}</b><em>${esc(f.note || "")}</em></div>`).join("")}</div>`;
    else h += `<p class="note">DXの数値目標（投資額・削減時間など）は、読んだ資料には見当たりませんでした。</p>`;
    h += `<p class="note">出典</p>${srcs(X.src)}`;
  }
  if (d.takeaways?.length) h += `<h2>読みどころ</h2><ul>${d.takeaways.map(t => `<li>${esc(t)}</li>`).join("")}</ul>`;
  h += `<p class="chips lm-ask"><span class="muted small">質問欄で深掘り</span><button type="button" class="chip" data-ask="${esc(n)}の中計は？">中計の進み具合</button><button type="button" class="chip" data-ask="${esc(n)}のDXは？">同業とDXを比べる</button></p>`;
  h += `<p class="note">会社サイト・適時開示・${v.market === "us" ? "年次報告書（10-K）" : "有価証券報告書"}を Claude が ${esc(d.read || "")} に読んで手で整理しました。実績は決算の数字です。${esc(d.caveat || "")} 誤りを含むことがあるので、大事な判断には出典をご確認ください。</p>`;
  return h;
}

// 有報の「経営方針・対処すべき課題」から機械で抜き出した中計（data/u/plan/<id>.json、scripts/plans.py）。
// 目標と今の実績は画面で照らし合わせる。読み違いがあり得るので、抜き出した元の文も見せる
const PLAN_ACT = { revenue: ["revenue", "money"], operating_income: ["operating_income", "money"], ordinary_income: ["ordinary_income", "money"],
  net_income: ["net_income", "money"], pretax_income: ["pretax_income", "money"], op_margin: ["op_margin", "pct"], roe: ["roe", "pct"],
  payout: ["payout", "pct"], equity_ratio: ["equity_ratio", "pct"], eps: ["eps", "yen"] };
function planVsActual(x, v) {
  const m = PLAN_ACT[x.key], A = v.annual || [];
  const get = r => m[0] === "payout" ? payoutOf(r) : r[m[0]];
  const last = m && [...A].reverse().find(r => get(r) != null);
  if (!last || (m[1] === "money" && v.currency !== "JPY")) return null;
  const raw = get(last);
  const val = m[1] === "money" ? raw / 1e8 : m[1] === "pct" ? raw * 100 : raw;
  const fy = +last.end.slice(0, 4) - (+last.end.slice(5, 7) <= 3 ? 1 : 0); // 3月期までは前の年度
  const ty = +(String(x.when || "").match(/20\d\d/) || [])[0] || null;
  const tfy = ty && /月期/.test(x.when) && +(x.when.match(/(\d{1,2})月期/) || [])[1] <= 3 ? ty - 1 : ty;
  const low = /以下|以内/.test(x.qual || "");
  const ok = low ? val <= x.value : val >= x.value;
  const fmt = n => m[1] === "money" ? fmtOku(n) : m[1] === "pct" ? n.toFixed(1) + "%" : n.toFixed(1) + "円";
  let st, cls = "";
  if (ok) { st = tfy && fy < tfy ? "もう届いている" : "達成"; cls = "ok"; }
  else if (tfy && fy >= tfy) { st = "未達"; cls = "ng"; }
  else st = m[1] === "pct" ? `あと ${Math.abs(x.value - val).toFixed(1)}ポイント` : x.value > 0 && val > 0 ? `目標の${Math.round(val / x.value * 100)}%まで来ている` : "まだ届いていない";
  return { actual: fmt(val), when: last.end.slice(0, 7) + "期", st, cls };
}
const fmtOku = n => Math.abs(n) >= 10000 ? (n / 10000).toFixed(Math.abs(n) >= 100000 ? 0 : 2).replace(/\.?0+$/, "") + "兆円" : Math.round(n).toLocaleString("ja-JP") + "億円";
const planTarget = x => (x.unit === "億円" ? fmtOku(x.value) : x.value.toLocaleString("ja-JP") + (x.unit === "%" ? "%" : x.unit)) + (x.qual || "");

function autoPlanTab(p, v, ex) {
  const n = short(v.name);
  let h = `<p class="plan-head">${p.name || p.period ? `${esc(p.name || "中期経営計画")}${p.period ? `（${esc(p.period)}）` : ""}の数値目標を、有価証券報告書から自動で抜き出しました。` : "有価証券報告書の「経営方針・対処すべき課題」から、目標にしている数字を自動で抜き出しました。"}</p>`;
  if (p.targets?.length) {
    h += `<h2>目標と今の実績</h2><div class="tbl-wrap"><table class="plan-tbl"><thead><tr><th>項目</th><th>目標</th><th>今の実績</th><th>状況</th></tr></thead><tbody>${p.targets.map(x => {
      const a = planVsActual(x, v);
      return `<tr><td>${esc(x.label)}${x.when ? `<br><span class="muted small">${esc(x.when)}</span>` : ""}</td><td><b>${esc(planTarget(x))}</b></td><td>${a ? `${esc(a.actual)}<br><span class="muted small">${esc(a.when)}</span>` : '<span class="muted">—</span>'}</td><td>${a ? `<span class="st ${a.cls}">${esc(a.st)}</span>` : ""}<details class="plan-src"><summary class="muted small">元の文</summary><span class="small">${esc(x.text || "")}</span></details></td></tr>`; }).join("")}</tbody></table></div>`;
  } else h += `<p class="muted">数値目標は文章からは読み取れませんでした（表が画像になっている、または数値目標を置いていない会社です）。</p>`;
  if (p.indicator) h += `<h2>目標とする経営指標（原文）</h2><div class="excerpt">${esc(p.indicator)}</div>`;
  const sents = (p.sentences || []).filter(s => !(p.indicator || "").includes(s.replace(/^\(\d+\)\S*?等/, "").slice(0, 30)));
  if (sents.length) h += `<h2>中計に触れた文（原文）</h2><ul>${sents.map(s => `<li>${esc(s)}</li>`).join("")}</ul>`;
  if (ex?.dx?.length) h += `<p class="note">DX・デジタルに触れた文は「事業とDX（原文）」タブにあります。</p>`;
  h += `<p class="chips lm-ask"><span class="muted small">質問欄で深掘り</span><button type="button" class="chip" data-ask="${esc(n)}の中計は？">中計の進み具合</button></p>`;
  h += `<p class="note">${esc(p.desc || "有価証券報告書")}（提出 ${esc(p.filed || "")}）の本文からプログラムで抜き出した簡易版です。表の列の取り違えなど、読み違いがあり得ます。大事な判断には<a href="${esc(p.url)}" target="_blank" rel="noopener">原文</a>をご確認ください。実績は決算の数字です。</p>`;
  return h;
}

function autoCard(v, c, S, U, ex, P) {
  const m = v.market, rows = (S?.companies || []).filter(x => x.market === m);
  const ranked = rows.filter(x => yenSize(x) != null).sort((a, b) => yenSize(b) - yenSize(a));
  const rank = ranked.findIndex(x => x.id === v.id) + 1;
  const st = U?.stats?.[v.sector]?.[m] || {};
  const facts = [], points = [];
  const cmp = (x, md, fmt, hi, lo) => x == null || md == null ? "" : x >= md + 0.01 ? `${hi}（中央値 ${fmt(md)}）` : x <= md - 0.01 ? `${lo}（中央値 ${fmt(md)}）` : `業種の中ほど（中央値 ${fmt(md)}）`;
  if (rank) facts.push({ label: "業種内の売上順位", value: `${rank}位`, note: `${mkt(m)}の上場${v.sector_name} ${ranked.length}社中` });
  if (margin(c) != null) facts.push({ label: c.pretax_margin != null ? "税引前利益率" : "営業利益率", value: pct(margin(c)), note: cmp(margin(c), st.margin, pct, "業種の中で高い", "業種の中で低い") });
  if (c.rev_cagr3 != null) facts.push({ label: "売上の伸び（3年平均）", value: signPct(c.rev_cagr3), note: cmp(c.rev_cagr3, st.growth, signPct, "業種より速い", "業種より遅い") });
  if (c.roe != null) facts.push({ label: "ROE", value: pct(c.roe), note: cmp(c.roe, st.roe, pct, "業種の中で高い", "業種の中で低い") });
  const val = valuation(v, P);
  if (val?.per != null) facts.push({ label: "PER（概算）", value: val.per.toFixed(1) + "倍", note: `株価 ${priceTxt(val.price, val.cur)}（${priceWhen(val.date, v.market, val.how)}）` });
  if (val?.cap != null) facts.push({ label: "時価総額（概算）", value: capTxt(val.cap, val.cur), note: "株価 × 株式数（日本の会社は自己株式を除く）" });
  const lastOf = k => [...(v.annual || [])].reverse().find(r => r[k] != null)?.[k];
  const med = k => { const xs = rows.map(x => x[k]).filter(x => x != null).sort((a, b) => a - b); return xs.length >= 5 ? xs[xs.length >> 1] : null; };
  const sal = lastOf("avg_salary");
  if (sal) facts.push({ label: "平均年間給与（単体）", value: Math.round(sal / 1e4).toLocaleString("ja-JP") + "万円",
    note: [lastOf("avg_age") && `平均${lastOf("avg_age").toFixed(1)}歳`, lastOf("avg_tenure") && `勤続${lastOf("avg_tenure").toFixed(1)}年`,
      med("avg_salary") && `業種の中央値 ${Math.round(med("avg_salary") / 1e4)}万円`].filter(Boolean).join("・") });
  const emp = lastOf("employees") || lastOf("employees_parent");
  if (emp) facts.push({ label: "従業員数", value: Math.round(emp).toLocaleString("ja-JP") + "人", note: lastOf("employees") ? "連結" : "単体" });
  const rr = lastOf("rnd_ratio");
  if (rr != null) facts.push({ label: "研究開発費の売上比", value: pct(rr), note: med("rnd_ratio") != null ? `業種の中央値 ${pct(med("rnd_ratio"))}` : "" });
  const fm = lastOf("female_mgr");
  if (fm != null) facts.push({ label: "女性管理職比率", value: pct(fm), note: med("female_mgr") != null ? `業種の中央値 ${pct(med("female_mgr"))}` : "" });
  // 直近の流れ
  const A = (v.annual || []).filter(r => r.revenue != null || r.net_income != null), a1 = A[A.length - 1], a0 = A[A.length - 2];
  if (a1 && a0) {
    const up = (x, y) => x != null && y != null ? (x >= y ? "増" : "減") : null;
    const r = up(a1.revenue, a0.revenue), n = up(a1.net_income, a0.net_income);
    const loss = a1.net_income != null && a1.net_income < 0;
    const t = loss ? (a0.net_income < 0 ? "赤字が続いています" : "赤字に転落しました") : (a0.net_income != null && a0.net_income < 0 ? "黒字に戻りました" : null);
    points.push({ title: "直近の決算", detail: `${a1.end.slice(0, 7)}期は${r ? r + "収" : ""}${n && !loss ? n + "益" : ""}${t ? "。純利益は" + t : ""}。${v.kk && a1.revenue == null ? "" : `売上 ${moneyU(a1.revenue, v.currency)}、`}純利益 ${moneyU(a1.net_income, v.currency)}。` });
  }
  // 連続増収
  let k = 0; for (let i = A.length - 1; i > 0 && A[i].revenue != null && A[i - 1].revenue != null && A[i].revenue > A[i - 1].revenue; i--) k++;
  if (k >= 3) points.push({ title: `${k}期連続の増収`, detail: `取れている${A.length}期のうち、直近${k}期続けて売上が増えています。` });
  if (c.equity_ratio != null) points.push({ title: "財務の厚さ", detail: `自己資本比率 ${pct(c.equity_ratio)}。${c.equity_ratio >= 0.6 ? "借入に頼らない厚い財務です。" : c.equity_ratio < 0.2 && !U?.financial?.includes(v.sector) ? "自己資本が薄めです。" : ""}` });
  if (c.latest_interim_yoy != null) points.push({ title: "直近の半期・四半期", detail: `${c.latest_interim_end || ""}までの${c.latest_interim_months || ""}か月の売上は前年同期比 ${signPct(c.latest_interim_yoy)}。` });
  if (ex) points.push({ title: "DX・デジタル・AI", detail: ex.dx?.length ? `年次報告書の本文で ${ex.dx.length}${ex.dx.length >= 8 ? "文以上" : "文"}が DX・デジタル・AI などに触れています（「事業とDX（原文）」で読めます）。` : "年次報告書の本文に、DX・デジタル・AI などに触れた文は見つかりませんでした。" });
  if (v.kk) for (const [t, x] of [["親会社", c.parent], ["所在地", v.place], ["設立", v.since], ["会社サイト", v.url]]) if (x) points.push({ title: t, detail: x });
  const lead = `${mkt(m)}の${v.sector ? v.sector_name : "会社（業種は見分けられず）"}${rank ? `で売上${rank}位（${ranked.length}社中）` : ""}。` +
    (margin(c) != null && st.margin != null ? (margin(c) >= st.margin + 0.01 ? "業種の中で稼ぐ力が強く、" : margin(c) <= st.margin - 0.01 ? "業種の中で利益率は低めで、" : "利益率は業種並みで、") : "") +
    (c.rev_cagr3 != null ? (c.rev_cagr3 >= 0.1 ? "売上が年10%以上伸びています。" : c.rev_cagr3 < 0 ? "売上は減っています。" : "売上は緩やかに伸びています。") : "");
  return { lead, facts, points, val };
}

// 業種の数字から見えること（自動）
function sectorPoints(S, st, rows) {
  const out = [], j = st.jp || {}, u = st.us || {};
  const diff = (a, b, l, fm, hi) => a != null && b != null && Math.abs(a - b) >= 0.01 && out.push({ title: `${l}は${a > b ? "日本" : "米国"}が上`, detail: `中央値で日本 ${fm(a)}、米国 ${fm(b)}${hi ? "。" + hi : "。"}` });
  diff(j.margin, u.margin, "稼ぐ力（税引前利益率）", pct);
  diff(j.growth, u.growth, "売上の伸び（3年平均）", signPct);
  diff(j.roe, u.roe, "ROE", pct);
  for (const m of ["jp", "us"]) {
    const r = rows.filter(c => c.market === m), loss = r.filter(c => c.margin != null && c.margin < 0).length;
    const big = r.filter(c => c.revenue_y).sort((a, b) => b.revenue_y - a.revenue_y);
    if (!r.length) continue;
    const top3 = big.slice(0, 3), sum = big.reduce((t, c) => t + c.revenue_y, 0), share = sum ? top3.reduce((t, c) => t + c.revenue_y, 0) / sum : null;
    out.push({ title: `${mkt(m)}の上位3社`, detail: `${top3.map(c => short(c.name)).join("、")}。${share != null && big.length > 5 ? `この3社で${mkt(m)}の業種全体の売上の${Math.round(share * 100)}%を占めます。` : ""}${loss ? `赤字の会社は${r.length}社中${loss}社。` : ""}` });
  }
  return out;
}

// ================================================================ 業界で比べる
const indState = { k: "margin" };
async function renderIndustry(sec) {
  clearCharts();
  const title = INDEX.sectors[sec];
  if (!title) { location.hash = ""; return; }
  document.title = `${title} | ${SITE}`;
  const rows = INDEX.companies.filter(c => c.sector === sec && mkOn(c.market));
  const card = await getJSON(`data/insight/sector_${sec}.json`);
  const by = m => rows.filter(c => c.market === m);
  const stat = (m, f) => median(by(m).map(f));
  const best = (m, f) => by(m).filter(c => f(c) != null).sort((a, b) => f(b) - f(a))[0];
  const cmp = [["稼ぐ力（税引前利益率の中央値）", margin, pct], ["伸び（売上の3年平均の中央値）", c => c.rev_cagr3, signPct], ["ROE（中央値）", c => c.roe, pct]];
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 業界 /</span><span>${esc(title)}</span></nav>
    <section class="ind-hero">
      <h1>${esc(card?.headline || `${title}、日米でどう違う？`)}</h1>
      <p class="lead">${esc(card?.lead || `${mkList().map(m => mkt(m) + by(m).length + "社").join("・")}の直近の通期決算から比べます。`)}</p>
    </section>
    <section class="cmp">${cmp.map(([l, f, fm]) => {
      const bs = mkList().map(m => best(m, f));
      return `<div class="panel"><span class="muted small">${l}</span>
        <div class="vs">${vsHtml(m => fm(stat(m, f)))}</div>
        <span class="small">最高は ${bs.map(b => b ? `${esc(short(b.name))} ${fm(f(b))}` : "—").join("／")}</span></div>`;
    }).join("")}</section>
    ${card?.points?.length ? `<section class="panel"><h2>押さえるべき点</h2><ul class="points">${card.points.map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail)}</span></li>`).join("")}</ul>
      ${card.dx ? `<h3>DX・デジタルの違い</h3><p>${esc(card.dx)}</p>` : ""}</section>` : ""}
    <section class="panel">
      <div class="panel-head"><h2>1社ずつ並べる</h2>
        <div class="chips">${[["margin", "税引前利益率"], ["growth", "売上の伸び"], ["roe", "ROE"]].map(([k, l]) =>
          `<button type="button" class="chip" data-k="${k}" aria-pressed="${indState.k === k}">${l}</button>`).join("")}</div></div>
      <div id="strips"></div>
    </section>
    <section class="cards" id="co-cards">${rows.slice().sort((a, b) => (yenSize(b) || 0) - (yenSize(a) || 0)).map(c => `
      <a class="co-card" href="#co=${c.id}"><span class="muted small"><i class="dot ${c.market}"></i>${mkt(c.market)} ${esc(c.code)}</span>
        <b>${esc(c.name)}</b><span class="small">${esc(DIGEST[c.id]?.one_liner || `売上 ${moneyU(c.revenue, c.currency)}・利益率 ${pct(margin(c))}`)}</span></a>`).join("")}</section>
    <aside class="ask wide" id="ind-ask"></aside>`;
  const drawStrips = () => {
    const f = { margin, growth: c => c.rev_cagr3, roe: c => c.roe }[indState.k];
    const fm = indState.k === "growth" ? signPct : pct;
    const vals = rows.map(f).filter(x => x != null);
    if (!vals.length) { $("#strips").innerHTML = '<p class="muted">データがありません。</p>'; return; }
    const lo = Math.min(0, ...vals), hi = Math.max(...vals) * 1.05 || 0.01;
    const pos = x => (x - lo) / (hi - lo) * 100;
    $("#strips").innerHTML = mkList().filter(m => by(m).length).map(m => {
      const s = by(m).filter(c => f(c) != null).sort((a, b) => f(a) - f(b)), md = stat(m, f);
      return `<div class="strip-row"><span class="strip-l ${m}">${mkt(m)}</span><div class="strip">
        ${md != null ? `<div class="med ${m}" style="left:${pos(md)}%"></div>` : ""}
        ${s.map(c => `<a href="#co=${c.id}" class="pt" style="left:${pos(f(c))}%"><i class="dot ${m}"></i><b>${esc(short(c.name))}</b><span>${fm(f(c))}</span></a>`).join("")}
      </div></div>`;
    }).join("") + `<div class="strip-ax"><span>${fm(lo)}</span><span>点線は中央値</span><span>${fm(hi)}</span></div>`;
    // 名前が重ならないよう、左から順に空いている段へ置く
    $$(".strip").forEach(st => {
      const ends = [];
      $$(".pt", st).forEach(pt => {
        const sr = st.getBoundingClientRect();
        if (pt.getBoundingClientRect().right > sr.right + 50) pt.classList.add("flip"); // 右端からはみ出す名前は点の左側へ
        const pr = pt.getBoundingClientRect(), l = pr.left - sr.left, r = pr.right - sr.left;
        let lane = ends.findIndex(e => e + 8 < l); if (lane < 0) { lane = ends.length; ends.push(0); }
        ends[lane] = r; pt.style.top = 10 + lane * 28 + "px";
      });
      st.style.height = 20 + Math.max(1, ends.length) * 28 + "px";
    });
    $$("[data-k]").forEach(b => b.setAttribute("aria-pressed", b.dataset.k === indState.k));
  };
  $$("[data-k]").forEach(b => b.onclick = () => { indState.k = b.dataset.k; drawStrips(); });
  window.onresize = () => location.hash.startsWith("#ind=") && drawStrips();
  drawStrips();
  askPanel($("#ind-ask"), { target: "sector:" + sec, title: `${title}について聞く`, note: "日米各社の決算指標と特徴カードから答えます。",
    faq: card?.faq || [], placeholder: "例：日本で利益率が高いのはなぜ？", base: { group: sec } });
  window.scrollTo(0, 0);
}

// ================================================================ 全業種（日米の上場企業ほぼ全部、数字だけ）
let UNI = null;
const loadUni = async () => UNI ||= await getJSON("data/u/index.json");
// 有報を出している日本の非上場企業（scripts/unlisted.py）。上場企業の順位・中央値・つながりには混ぜず、検索・会社ページ・M&A・会社名の質問だけで使う
let UNL = null;
const loadUnl = async () => { if (UNL) return UNL; const [d, k] = await Promise.all([getJSON("data/u/unlisted.json"), getJSON("data/u/kessan.json")]), rows = [...(d?.companies || []), ...kkRows(k)];
  return UNL ||= { rows, byId: Object.fromEntries(rows.map(c => [c.id, c])), updated: d?.updated }; };
const isUnl = id => /^JP_(E\d{5}|C\d{13})$/.test(id);
// 官報の決算公告だけの会社（scripts/kessan.py。ID は JP_C＋法人番号、kk: 1）。貸借対照表と純利益だけの会社が多く、売上は無いことがある
function kkRows(d) {
  if (!d) return [];
  const at = Object.fromEntries(d.fields.map((f, i) => [f, i])), M = x => x == null ? null : x * 1e6, div = (a, b) => a != null && b > 0 ? a / b : null;
  return d.companies.map(r => {
    const g = f => r[at[f]], eq = M(g("eq")), ni = M(g("ni")), rev = M(g("rev")), sec = g("sec"), pbr = d.pbr[sec], biz = d.biz[sec] ? [d.biz[sec]] : [];
    const no = !sec ? "業種を見分けられないので、値段は見積もりません" : g("golf") ? "会員が株主になっていることの多いゴルフ場の会社なので、値段は見積もりません" : !(eq > 0) ? "債務超過（純資産がマイナス）のため、見積もれません" : !pbr ? "比べられる上場同業が少なく、見積もれません" : null;
    return { id: "JP_C" + g("id"), name: g("name"), market: "jp", code: "非上場", currency: "JPY", unlisted: 1, kk: 1, sector: sec, fy_end: g("end"), total_assets: M(g("ta")), equity: eq, net_income: ni, revenue: rev,
      operating_income: M(g("op")), pretax_income: M(g("pt")), rev_growth: rev != null && g("revp") > 0 ? g("rev") / g("revp") - 1 : null, rev_cagr3: g("cagr"), roe: div(ni, eq), equity_ratio: div(eq, M(g("ta"))),
      op_margin: div(M(g("op")), rev), pretax_margin: div(M(g("pt")), rev), net_margin: div(ni, rev), parent: g("parent"), owners: g("owners"), place: g("place"), employees: g("emp"), amort: 1, b: biz, mb: biz,
      ...(no ? { no_price: no } : { est_pbr: pbr, est_cap: eq * pbr }) };
  });
}
const KK = {};
async function kkJSON(kind, corp) {
  if (kind !== "u/view" && kind !== "u/rel") return null;
  const k = corp.slice(-2), c = (await (KK[k] ||= getJSON(`data/u/kk/${k}.json`)))?.[corp]; if (!c) return null;
  if (kind === "u/rel") return { affiliates: c.parent ? [{ name: c.parent, kind: "parent", vote: c.parent_vote ?? null }] : [], shareholders: [] };
  const [X, U] = await Promise.all([loadUnl(), loadUni()]), r = X.byId["JP_C" + corp] || {}, div = (a, b) => a != null && b > 0 ? a / b : null;
  return { id: "JP_C" + corp, name: r.name || c.full, market: "jp", code: "非上場", unlisted: true, kk: true, corp, place: c.place, sector: r.sector, sector_name: U?.sectors[r.sector] || "業種不明", segment: "官報の決算公告", currency: "JPY", about: c.about, url: c.url, since: c.since,
    annual: c.annual.map(a => ({ ...a, op_margin: div(a.operating_income, a.revenue), pretax_margin: div(a.pretax_income, a.revenue), net_margin: div(a.net_income, a.revenue), roe: div(a.net_income, a.equity), equity_ratio: div(a.equity, a.total_assets) })), interim: [],
    sources: [{ desc: "官報の決算公告（Gビズインフォ、経済産業省）", filed: c.day, url: `https://info.gbiz.go.jp/hojin/ichiran?hojinBango=${corp}` }] };
}
const uniState = { k: "margin", sort: ["revenue_y", -1], q: "", shown: 100 };
const UNI_K = { margin: ["稼ぐ力（税引前利益率）", pct], growth: ["売上の伸び（3年平均）", signPct], roe: ["ROE", pct] };

async function renderAll() {
  clearCharts();
  document.title = `全業種 | ${SITE}`;
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const U = await loadUni();
  if (!U) { $("#app").innerHTML = '<p>全業種のデータはまだ集めている途中です。しばらくしてからご覧ください。 <a href="#">入口へ戻る</a></p>'; return; }
  const nj = U.companies.filter(r => r[0].startsWith("JP_")).length, nu = U.companies.length - nj;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 全業種</span></nav>
    <section class="ind-hero"><h1>${MK === "all" ? "33業種を、日米で並べる。" : `${mkt(MK)}の33業種を並べる。`}</h1>
      <p class="lead">${mkList().map(m => `${mkt(m)} ${(m === "jp" ? nj : nu).toLocaleString("ja-JP")}社`).join("・")}の直近の通期決算から、業種ごとの「真ん中の会社」を比べます。比べるのは売上100億円以上（外貨は目安の為替で円に換算）の会社です。米国に上場する外国企業は「米国」に含めています。業種名を押すと、その業種の全社が見られます。</p></section>
    <section class="panel">
      <div class="panel-head"><div><h2>業種ごとの中央値</h2><p class="muted">${mkList().map(m => `<i class="dot ${m}"></i>${mkt(m)}`).join(" ")}${MK === "all" ? "。線が長いほど日米の差が大きい。" : "。上の切り替えを「全体」にすると米国と並べて比べられます。"}</p></div>
        <div class="chips">${Object.entries(UNI_K).map(([k, [l]]) => `<button type="button" class="chip" data-uk="${k}" aria-pressed="${uniState.k === k}">${l.replace(/（.*）/, "")}</button>`).join("")}</div></div>
      <div id="dumb"></div>
      <p class="note">※ 銀行・証券・保険・その他金融は売上高の考え方が違うため、利益率は参考程度に（銀行・保険の売上は「経常収益」です）。点が端にある業種は、軸の範囲の外の値です（右の数字が実際の値）。3社未満の業種は中央値を出していません。米国は SEC の業種コード（SIC）を東証33業種に読み替えています。</p>
    </section>`;
  const draw = () => {
    const [label, fm] = UNI_K[uniState.k];
    const rows = Object.entries(U.sectors).map(([sec, name]) => ({ sec, name, s: U.stats[sec] || {} }))
      .map(r => ({ ...r, j: mkOn("jp") ? r.s.jp?.[uniState.k] : null, u: mkOn("us") ? r.s.us?.[uniState.k] : null }))
      .filter(r => r.j != null || r.u != null)
      .sort((a, b) => (b.j ?? b.u ?? -9) - (a.j ?? a.u ?? -9));
    const vals = rows.flatMap(r => [r.j, r.u]).filter(x => x != null);
    // 赤字の新興企業が多い業種などで軸が伸びすぎないよう、表示範囲に上限・下限を置く（外れた点は端に寄せる）
    const [cLo, cHi] = { margin: [-0.15, 0.35], growth: [-0.15, 0.3], roe: [-0.2, 0.35] }[uniState.k];
    const lo = Math.max(cLo, Math.min(0, ...vals)), hi = Math.min(cHi, Math.max(...vals, 0.01) * 1.08);
    const pos = x => (Math.max(lo, Math.min(hi, x)) - lo) / (hi - lo) * 100;
    $("#dumb").innerHTML = `<div class="db-ax"><span></span><span>${fm(lo)}</span><span>${label}</span><span>${fm(hi)}</span></div>` +
      rows.map(r => {
        const a = r.j ?? r.u, b = r.u ?? r.j;
        return `<a class="db-row" href="#sec=${r.sec}"><span class="db-n">${esc(r.name)}${U.financial.includes(r.sec) ? "※" : ""}
            <em>${MK === "all" ? `${r.s.jp?.n || 0}・${r.s.us?.n || 0}社（比較 ${r.s.jp?.nc ?? 0}・${r.s.us?.nc ?? 0}）` : `${r.s[MK]?.n || 0}社（比較 ${r.s[MK]?.nc ?? 0}）`}</em></span>
          <span class="db-t"><i class="db-zero" style="left:${pos(0)}%"></i>
            ${a != null ? `<i class="db-line" style="left:${pos(Math.min(a, b))}%;width:${Math.abs(pos(a) - pos(b))}%"></i>` : ""}
            ${r.j != null ? `<i class="db-dot jp" style="left:${pos(r.j)}%" title="日本 ${fm(r.j)}"></i>` : ""}
            ${r.u != null ? `<i class="db-dot us" style="left:${pos(r.u)}%" title="米国 ${fm(r.u)}"></i>` : ""}</span>
          <span class="db-v">${mkList().map(m => `<b class="${m}">${fm(m === "jp" ? r.j : r.u)}</b>`).join("")}</span></a>`;
      }).join("");
    $$("[data-uk]").forEach(b => b.setAttribute("aria-pressed", b.dataset.uk === uniState.k));
  };
  $$("[data-uk]").forEach(b => b.onclick = () => { uniState.k = b.dataset.uk; draw(); });
  draw();
  window.scrollTo(0, 0);
}

async function renderSector(sec) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const [U, S] = await Promise.all([loadUni(), getJSON(`data/u/sector/${sec}.json`)]);
  if (!U || !S) { $("#app").innerHTML = '<p>この業種のデータはまだありません。 <a href="#all">全業種へ</a></p>'; return; }
  document.title = `${S.name} | ${SITE}`;
  const rows = S.companies.filter(c => mkOn(c.market)).map(c => ({ ...c, revenue_y: yenSize(c), margin: margin(c),
    mcap_y: toYen(c.market_cap, c.currency), equity_y: toYen(c.equity, c.currency) }));
  const st = U.stats[sec] || {}, fin = U.financial.includes(sec);
  const by = m => rows.filter(c => c.market === m);
  const big = rows.filter(c => c.revenue_y).sort((a, b) => b.revenue_y - a.revenue_y);
  const floor = big[Math.min(big.length - 1, 49)]?.revenue_y || 0; // 利益率・伸びの順位は売上上位50社の規模以上に限る
  const top = (f, n = 8) => rows.filter(c => f(c) != null && c.revenue_y >= floor).sort((a, b) => f(b) - f(a)).slice(0, n);
  const li = (c, v) => `<li><a href="#co=${c.id}"><i class="dot ${c.market}"></i>${esc(short(c.name))}</a><b>${v}</b></li>`;
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ <a href="#all">全業種</a> /</span><span>${esc(S.name)}</span></nav>
    <section class="ind-hero"><h1>${esc(S.name)}</h1>
      <p class="lead">${mkList().map(m => `${mkt(m)} ${by(m).length}社`).join("・")}。直近の通期決算から。${fin ? "金融業は売上高の考え方が違うため、利益率は参考程度にご覧ください。" : ""}</p></section>
    ${(() => { const ps = sectorPoints(S, st, rows); return ps.length ? `<section class="panel"><h2 class="h-sm">数字から見えること</h2><ul class="points">${ps.map(p => `<li><b>${esc(p.title)}</b><span>${esc(p.detail)}</span></li>`).join("")}</ul><p class="note">直近の通期決算から自動で作った要点です。中央値は売上100億円以上の会社。</p></section>` : ""; })()}
    <section class="cmp">${Object.entries(UNI_K).map(([k, [l, fm]]) => `<div class="panel"><span class="muted small">${l}の中央値（売上100億円以上 ${mkList().map(m => `${mkt(m)}${st[m]?.nc ?? 0}社`).join("・")}）</span>
      <div class="vs">${vsHtml(m => fm(st[m]?.[k]))}</div></div>`).join("")}</section>
    <section class="panel">
      <div class="panel-head"><div><h2>業種マップ</h2><p class="muted">右ほど売上が伸びていて、上ほど稼ぐ力が強い。円の大きさは売上の規模。点を押すと会社へ。</p></div></div>
      <div class="legend">${mkList().map(m => `<span><i class="dot ${m}"></i>${mkt(m)}</span>`).join("")}</div>
      <div class="chart-box tall"><canvas id="smap"></canvas></div>
      <p class="note">見やすさのため、伸び −30〜+50%、利益率 −30〜+50% の外にある会社は端に寄せています。</p>
    </section>
    <section class="ranks">
      <div class="panel"><h2 class="h-sm">売上が大きい</h2><ol class="rank">${big.slice(0, 8).map(c => li(c, moneyIn(c.revenue, c.currency, "JPY"))).join("")}</ol></div>
      <div class="panel"><h2 class="h-sm">稼ぐ力が強い</h2><ol class="rank">${top(c => c.margin).map(c => li(c, pct(c.margin))).join("")}</ol></div>
      <div class="panel"><h2 class="h-sm">売上の伸びが大きい</h2><ol class="rank">${top(c => c.rev_cagr3).map(c => li(c, signPct(c.rev_cagr3))).join("")}</ol></div>
      ${rows.some(c => c.avg_salary) ? `<div class="panel"><h2 class="h-sm">平均年収が高い（日本・単体）</h2><ol class="rank">${rows.filter(c => c.avg_salary).sort((a, b) => b.avg_salary - a.avg_salary).slice(0, 8).map(c => li(c, Math.round(c.avg_salary / 1e4).toLocaleString("ja-JP") + "万円")).join("")}</ol></div>` : ""}
      ${rows.some(c => c.rnd_ratio) ? `<div class="panel"><h2 class="h-sm">研究開発に厚い（売上比）</h2><ol class="rank">${top(c => c.rnd_ratio).map(c => li(c, pct(c.rnd_ratio))).join("")}</ol></div>` : ""}
    </section>
    <p class="note">「稼ぐ力」と「伸び」は、この業種で売上上位50社の規模以上の会社から選んでいます。</p>
    <section class="panel tbl-wrap">
      <div class="panel-head"><h2>全社の一覧</h2>
        <div class="controls">
          <label class="ctl"><span class="sr">会社名で絞る</span><input id="uq" placeholder="会社名で絞る" value="${esc(uniState.q)}"></label></div></div>
      <table id="utbl"></table><div id="umore"></div>
      <p class="note">${fxNote(rows, "JPY")}</p>
    </section>`;

  if (window.Chart) {
    const cl = (x, a, b) => Math.max(a, Math.min(b, x));
    const pts = rows.filter(c => c.rev_cagr3 != null && c.margin != null);
    const maxR = Math.max(1, ...pts.map(c => c.revenue_y || 0));
    const ds = mkList().map(m => ({ label: mkt(m), data: pts.filter(c => c.market === m).map(c => ({
      x: cl(c.rev_cagr3, -0.3, 0.5) * 100, y: cl(c.margin, -0.3, 0.5) * 100, r: 2 + Math.sqrt((c.revenue_y || 0) / maxR) * 18, c })),
      backgroundColor: css(`--${m}-soft`), borderColor: css(`--${m}`), borderWidth: 1 }));
    const o = baseOptions(v => v + "%", { plugins: { legend: { display: false },
      tooltip: { callbacks: { label: x => `${x.raw.c.name}：伸び ${signPct(x.raw.c.rev_cagr3)}・利益率 ${pct(x.raw.c.margin)}` } } },
      onClick: (e, els) => { if (els.length) location.hash = "co=" + ds[els[0].datasetIndex].data[els[0].index].c.id; } });
    o.scales.x = { ...o.scales.y, title: { display: true, text: "売上の伸び（3年平均）", color: css("--text-2") } };
    o.scales.y = { ...o.scales.y, title: { display: true, text: "税引前利益率", color: css("--text-2") } };
    charts.push(new Chart($("#smap"), { type: "bubble", data: { datasets: ds }, options: o }));
  }

  const COLS = [["name", "会社"], ["revenue_y", "売上"], ["mcap_y", "時価総額"], ["equity_y", "純資産"], ["pbr", "PBR"], ["rev_cagr3", "伸び(3年)"], ["margin", "利益率"], ["roe", "ROE"], ["equity_ratio", "自己資本比率"], ["avg_salary", "平均年収"]];
  const drawTable = () => {
    const [key, dir] = uniState.sort, q = uniState.q.toLowerCase().normalize("NFKC");
    const list = rows.filter(c => (!q || (c.name + " " + c.code).toLowerCase().normalize("NFKC").includes(q)))
      .sort((a, b) => { const x = a[key], y = b[key]; if (x == null) return 1; if (y == null) return -1;
        return (typeof x === "string" ? x.localeCompare(y, "ja") : x - y) * dir; });
    $("#utbl").innerHTML = `<thead><tr>${COLS.map(([k, l]) => `<th class="sortable${k === "name" ? " l" : ""}" data-k="${k}">${l}${k === key ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
      <tbody>${list.slice(0, uniState.shown).map(c => `<tr class="link" data-id="${c.id}"><td><i class="dot ${c.market}"></i>${esc(c.name)}<span class="tag">${esc(c.code)}</span></td>
        <td>${moneyCell(c.revenue, c.currency, "JPY")}</td><td>${moneyCell(c.market_cap, c.currency, "JPY")}</td><td>${moneyCell(c.equity, c.currency, "JPY")}</td><td>${c.pbr != null ? c.pbr.toFixed(2) + "倍" : "—"}</td><td class="${cls(c.rev_cagr3)}">${signPct(c.rev_cagr3)}</td><td>${pct(c.margin)}</td><td>${pct(c.roe)}</td><td>${pct(c.equity_ratio)}</td><td>${c.avg_salary ? Math.round(c.avg_salary / 1e4).toLocaleString("ja-JP") + "万円" : "—"}</td></tr>`).join("")}</tbody>`;
    $("#umore").innerHTML = list.length > uniState.shown ? `<button type="button" class="btn-soft" id="umore-b">あと${Math.min(100, list.length - uniState.shown)}社を表示（全${list.length}社）</button>` : "";
    $("#umore-b") && ($("#umore-b").onclick = () => { uniState.shown += 100; drawTable(); });
    $$("#utbl th").forEach(th => th.onclick = () => { const k = th.dataset.k;
      uniState.sort = [k, uniState.sort[0] === k ? -uniState.sort[1] : k === "name" ? 1 : -1]; drawTable(); });
    $$("#utbl tr.link").forEach(tr => tr.onclick = () => location.hash = "co=" + tr.dataset.id);
  };
  $("#uq").oninput = e => { uniState.q = e.target.value; uniState.shown = 100; drawTable(); };
  drawTable();
  window.scrollTo(0, 0);
}

// ================================================================ 一覧表
const state = { sector: store.get("sector", "all"),
                metric: store.get("metric", "pretax_margin"), sort: store.get("sort", ["pretax_margin", -1]) };
const METRICS = {
  pretax_margin: { label: "税引前利益率", fmt: pct },
  op_margin: { label: "営業利益率", fmt: pct },
  net_margin: { label: "純利益率", fmt: pct },
  roe: { label: "ROE", fmt: pct },
  equity_ratio: { label: "自己資本比率", fmt: pct },
  rev_growth: { label: "売上成長率（前年比）", fmt: signPct },
  rev_cagr3: { label: "売上成長率（3年平均）", fmt: signPct },
  latest_interim_yoy: { label: "直近の期中売上（前年同期比）", fmt: signPct },
};
if (!METRICS[state.metric]) state.metric = "pretax_margin";
const filtered = () => INDEX.companies.filter(c => mkOn(c.market) && (state.sector === "all" || c.sector === state.sector));
const segHtml = (name, options, cur) => `<div class="seg" role="group" aria-label="${esc(name)}">${options.map(([v, l]) =>
  `<button type="button" data-${name}="${v}" aria-pressed="${v === cur}">${esc(l)}</button>`).join("")}</div>`;

function renderList() {
  clearCharts();
  document.title = `一覧表 | ${SITE}`;
  const sectors = Object.entries(INDEX.sectors).filter(([k]) => INDEX.companies.some(c => c.sector === k));
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ 一覧表</span></nav>
    <div class="controls">
      ${segHtml("sector", [["all", "全業種"], ...sectors], state.sector)}
    </div>
    <section class="panel">
      <div class="controls"><h2 style="margin:0">企業比較</h2>
        <label class="ctl">指標 <select id="metric">${Object.entries(METRICS).map(([k, m]) =>
          `<option value="${k}" ${k === state.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label></div>
      <p class="note">各社の直近通期（米国は直近の10-K）。比率で比べるので通貨の違いは影響しません。棒を押すと会社のページへ。</p>
      <div class="chart-box" id="bar-box"><canvas id="bar"></canvas></div>
    </section>
    <section class="panel tbl-wrap">
      <h2>一覧</h2>
      <p class="note">売上は円にそろえて表示しています（米国の会社は1ドル${FX.USD}円の目安で換算し、元の金額を小さく添えています）。見出しで並べ替え、行を押すと会社のページへ。</p>
      <table id="list"></table>
    </section>`;
  $$("[data-sector]").forEach(b => b.onclick = () => { state.sector = b.dataset.sector; store.set("sector", state.sector); renderList(); });
  $("#metric").onchange = e => { state.metric = e.target.value; store.set("metric", state.metric); renderBar(); };
  renderBar(); renderTable();
}

function renderBar() {
  clearCharts();
  const m = METRICS[state.metric];
  const rows = filtered().filter(c => c[state.metric] != null).sort((a, b) => b[state.metric] - a[state.metric]);
  const box = $("#bar-box");
  box.style.height = Math.max(160, rows.length * 24 + 60) + "px";
  if (!rows.length) { box.innerHTML = '<p class="muted">データがありません。</p>'; return; }
  if (!box.querySelector("canvas")) box.innerHTML = '<canvas id="bar"></canvas>';
  if (!window.Chart) return;
  const markets = [["jp", "日本", "--jp"], ["us", "米国", "--us"]].filter(([k]) => rows.some(r => r.market === k));
  charts.push(new Chart($("#bar"), {
    type: "bar",
    data: { labels: rows.map(r => r.name), datasets: markets.map(([k, l, c]) => ({
      label: l, data: rows.map(r => r.market === k ? r[state.metric] * 100 : null),
      backgroundColor: css(c), borderRadius: 4, borderSkipped: false, barThickness: 14, grouped: false })) },
    options: baseOptions(null, {
      indexAxis: "y", interaction: { mode: "nearest", axis: "y", intersect: false },
      plugins: { legend: { display: markets.length > 1, labels: { color: css("--text-2"), boxWidth: 12, boxHeight: 12 } },
                 tooltip: { filter: i => i.raw != null, callbacks: { label: c => `${m.label}: ${m.fmt(c.raw / 100)}` } } },
      scales: { x: { ticks: { color: css("--text-2"), callback: v => v + "%" }, grid: { color: css("--grid") } },
                y: { ticks: { color: css("--text"), autoSkip: false, font: { size: 12 } }, grid: { display: false } } },
      onClick: (e, els) => { if (els.length) location.hash = "co=" + rows[els[0].index].id; },
    }),
  }));
}

const COLS = [["name", "会社", "l"], ["sector", "業種", "l"], ["fy_end", "決算期", ""], ["revenue", "売上高", ""],
  ["market_cap", "時価総額", ""], ["equity", "純資産", ""], ["pbr", "PBR", ""],
  ["rev_growth", "前年比", ""], ["rev_cagr3", "3年平均", ""], ["op_margin", "営業利益率", ""], ["pretax_margin", "税引前利益率", ""],
  ["net_margin", "純利益率", ""], ["roe", "ROE", ""], ["equity_ratio", "自己資本比率", ""], ["latest_interim_yoy", "直近期中の売上前年比", ""]];

function renderTable() {
  const [key, dir] = state.sort;
  const rows = filtered().slice().sort((a, b) => {
    const yen = r => key === "revenue" ? yenSize(r) : ["market_cap", "equity"].includes(key) ? toYen(r[key], r.currency) : r[key];
    const x = yen(a), y = yen(b);
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y, "ja") : x - y) * dir;
  });
  const t = $("#list");
  t.innerHTML = `<thead><tr>${COLS.map(([k, l, c]) =>
    `<th class="sortable ${c}" data-k="${k}" ${k === key ? `aria-sort="${dir > 0 ? "ascending" : "descending"}"` : ""}>${esc(l)}${k === key ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(r => `<tr class="link" data-id="${r.id}">
      <td>${esc(r.name)}<span class="tag">${esc(r.code)}</span></td><td class="l">${esc(INDEX.sectors[r.sector])}</td><td>${ym(r.fy_end)}</td>
      <td>${moneyCell(r.revenue, r.currency, "JPY")}</td><td>${moneyCell(r.market_cap, r.currency, "JPY")}</td><td>${moneyCell(r.equity, r.currency, "JPY")}</td><td>${r.pbr != null ? r.pbr.toFixed(2) + "倍" : "—"}</td><td class="${cls(r.rev_growth)}">${signPct(r.rev_growth)}</td><td class="${cls(r.rev_cagr3)}">${signPct(r.rev_cagr3)}</td>
      <td>${pct(r.op_margin)}</td><td>${pct(r.pretax_margin)}</td><td>${pct(r.net_margin)}</td><td>${pct(r.roe)}</td><td>${pct(r.equity_ratio)}</td>
      <td class="${cls(r.latest_interim_yoy)}">${signPct(r.latest_interim_yoy)}${r.latest_interim_end ? `<span class="muted small"> (${ym(r.latest_interim_end)}, ${r.latest_interim_months}か月)</span>` : ""}</td>
    </tr>`).join("")}</tbody>`;
  $$("th.sortable", t).forEach(th => th.onclick = () => {
    const k = th.dataset.k;
    state.sort = [k, state.sort[0] === k ? -state.sort[1] : (["name", "sector", "fy_end"].includes(k) ? 1 : -1)];
    store.set("sort", state.sort); renderTable();
  });
  $$("tr.link", t).forEach(tr => tr.onclick = () => location.hash = "co=" + tr.dataset.id);
}

// ================================================================ つながり（オントロジー）
let ONTO = null;
async function loadOnto() {
  if (ONTO) return ONTO;
  const d = await getJSON("data/onto/index.json");
  if (!d) return null;
  // 1社1行の要約: id, name, mk(国), s(業種), sub(建設業の細分類), b(営む事業), mb(主力), t({テーマ: 言及回数}), rev, cur, m(利益率), roe
  d.companies.forEach(c => { c.market = c.mk; c.sector = c.s; c.business = c.b || []; c.main_business = c.mb || []; c.t ||= {}; });
  d.byId = Object.fromEntries(d.companies.map(c => [c.id, c]));
  d.label = (kind, k) => kind === "grp" ? (d.byId[k] ? `${d.byId[k].name}グループ` : null) : kind === "sub" ? d.subs[k] : kind === "sec" ? d.sectors[k] : kind === "biz" || kind === "main" ? d.business_types[k] : d.themes[k];
  return ONTO = d;
}
const ontoDetail = id => getJSON(`data/onto/co/${id}.json`);
const REL_KIND = { sec: "業種", sub: "建設業の細分類", main: "主力事業", biz: "営んでいる事業", theme: "取り組みテーマ", grp: "グループ" };
const relLink = (O, kind, k, n) => `<a class="chip" href="#rel=${kind}:${k}">${esc(O.label(kind, k))}${n != null ? ` <span class="muted">${n}</span>` : ""}</a>`;

// 年次報告書の本文から DX・デジタルに触れた文を拾う（会社ページの DX タブと質問欄の「〇〇のDXは？」で共通）
const DX_RE = { test: t => /DX|ＤＸ|デジタル|ＡＩ|人工知能|IoT|ＩｏＴ|ICT|ＩＣＴ|BIM|ＢＩＭ|クラウド|データ活用|データ基盤|(情報|基幹|管理|生産|設計)システム|システム開発|オンライン|ＷＥＢ|SNS|ＳＮＳ|アプリ|ロボット|自動化|遠隔|ドローン|デジタルツイン|3次元|３次元|ＥＣ|(^|[^A-Za-z])(AI|WEB|Web|EC)(?![A-Za-z])/.test(t) || /\b(digital|cloud|automat\w*|software|online|artificial intelligence)\b/i.test(t) };
const DX_SECT = { policy: "経営方針・対処すべき課題", mdna: "経営者による分析", rnd: "研究開発活動", sustainability: "サステナビリティ", business: "事業の内容", risks: "事業等のリスク" };
function dxSentences(text, max = 8) {
  const out = [], seen = new Set(), secs = text?.sections || {};
  for (const k of ["policy", "mdna", "rnd", "sustainability", "business", "risks"]) {
    for (const raw of String(secs[k] || "").split(/(?<=[。．])|(?<=\.)\s+/)) {
      const t = raw.trim().replace(/^[①-⑳・\s]+/, "");
      if (t.length < 25 || t.length > 260 || !DX_RE.test(t) || /単位|百万円|^\(|^（\s*[0-9０-９]/.test(t) || /システム障害|情報システムへの不正|サイバー攻撃等により/.test(t) && k === "risks") continue;
      const key = t.slice(0, 30); if (seen.has(key)) continue; seen.add(key);
      out.push({ t, k, sec: DX_SECT[k] });
    }
  }
  // 取り組みの文（〜を進める・導入・活用）を先に、リスクの文を後に
  const score = x => (/推進|導入|活用|開発|進め|取り組|取組|構築|強化|実現|開始/.test(x.t) ? 2 : 0) + (x.k === "risks" ? -2 : 0) + (/DX|ＤＸ|デジタル|AI|ＡＩ/.test(x.t) ? 1 : 0);
  return out.sort((a, b) => score(b) - score(a)).slice(0, max);
}

// 全角の英数字・空白をそろえる（「Ｇｒｅｅｎ　Ｅａｒｔｈ」→「Green Earth」）
const nfk = s => String(s || "").normalize("NFKC").replace(/\s+/g, " ").trim();
// 子会社の国を名前から推定（日本の有報の「関係会社の状況」には所在地の列を取り込んでいないため）
const coCountry = s => /Pty\.?\s*(Ltd|Limited)|Unit Trust|Australia/i.test(s) ? "豪州"
  : /\b(LLC|L\.\s?P\.?|LP|Inc\.?|Corp\.?|Corporation)(?=$|[\s,.)])/i.test(s) ? "米国"
  : /㈱|株式会社|㈲|有限会社|合同会社|㈹/.test(s) ? "日本"
  : /\b(Ltd|Limited|GmbH|B\.V\.|S\.A\.|Sdn|Pte|PT|Co\.,)/i.test(s) ? "海外" : null;
// 米国の登録名の飾り（「LENNAR CORP /NEW/」の /NEW/、末尾の Inc. など）を外す
const plainName = s => nfk(s).replace(/\s*\/[A-Z]{2,}\/?\s*$/, "").replace(/,?\s+(Inc|Corp|Corporation|Co|Ltd|plc)\.?$/i, "").trim();
const md = s => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

// つながりの要点: 会社ページの図・「要するに」と、質問欄の「つながりは？」で共通に使う
function linkFacts(O, n, ins, bizText, gc) {
  const L = n.links || {}, nmOf = x => nfk(short(O.byId[x.id]?.name || (typeof holderName === "function" ? holderName(x.name || "") : x.name || ""))), me = plainName(short(n.name));
  const H = L.holders || [], up = L.up || [], down = L.down || [];
  const parent = up.find(x => x.rel === "parent"), other = up.filter(x => x.rel !== "parent");
  const holdIds = new Map(H.filter(h => h.id).map(h => [h.id, h]));
  const listed = down.filter(x => x.id && x.rel !== "holding"), holding = down.filter(x => x.rel === "holding").sort((a, b) => (b.ratio || 0) - (a.ratio || 0));
  const cross = [...listed, ...holding].filter(x => holdIds.has(x.id)).map(x => ({ ...x, back: holdIds.get(x.id) }));
  const subs = down.filter(x => !x.id && x.rel === "subsidiary");
  // 事業セグメント（特徴カードの呼び名があれば添える: 「建築・不動産事業」→「建築・不動産（米国・豪州など）」）
  const card = ins?.segments?.items || [];
  const segs = (n.segments || []).filter(s => (s.sales || 0) > 0).map(s => {
    const c = card.find(x => x.sales != null && s.sales != null && Math.abs(x.sales - s.sales) <= 1);
    return { ...s, label: c && c.name !== s.name ? c.name : s.name };
  }).sort((a, b) => b.sales - a.sales);
  const tot = bizText?.match(/連結子会社\s*([0-9,，]+)\s*社/)?.[1], totA = bizText?.match(/(?:持分法適用(?:の)?関連会社|関連会社)\s*([0-9,，]+)\s*社/)?.[1];
  // 子会社を事業と国でまとめる（日本の会社だけ。米国は 10-K の子会社一覧で事業の列が無い）
  const byBiz = [];
  if (n.market === "jp") {
    for (const x of subs) {
      const k = nfk(x.business || "その他").replace(/事業$/, "").slice(0, 20) || "その他";
      let g = byBiz.find(b => b.k === k); if (!g) byBiz.push(g = { k, list: [], cc: {} });
      g.list.push(x); const cc = coCountry(x.name) || "不明"; g.cc[cc] = (g.cc[cc] || 0) + 1;
    }
    byBiz.sort((a, b) => b.list.length - a.list.length);
  }
  const trust = H.filter(h => h.kind === "trust"), trustSum = trust.reduce((s, h) => s + (h.ratio || 0), 0);
  const coHolders = H.filter(h => h.kind === "company");
  const ccTxt = cc => Object.entries(cc).filter(([k]) => k !== "不明").map(([k, v]) => `${k}${v}社`).join("・");

  // 会社サイトの「グループ会社一覧」（手で読み取った data/groupco/<id>.json があれば）
  const G = gc?.items?.length ? (() => {
    const cnt = k => { const m = new Map(); gc.items.forEach(x => m.set(x[k], (m.get(x[k]) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1]); };
    const home = n.market === "jp" ? "日本" : "米国", dom = gc.items.filter(x => x.country === home).length;
    return { n: gc.items.length, dom, abroad: gc.items.length - dom, byC: cnt("country"), byB: cnt("biz"), home };
  })() : null;
  const lines = [];
  const named = segs.filter(x => !/^(その他|全社|調整|消去|Other|Corporate)/i.test(x.label));
  if (named.length > 1) {
    const all = segs.reduce((s, x) => s + x.sales, 0), [s0, s1, s2] = named;
    lines.push(`稼ぎ頭は**${s0.label}**で、売上の ${pct(s0.sales / all)}。次が${s1.label}（${pct(s1.sales / all)}）${s2 ? `、${s2.label}（${pct(s2.sales / all)}）` : ""}。`);
  }
  if (parent) lines.push(`**${nmOf(parent)}の子会社**です（親会社の議決権 ${parent.vote != null ? parent.vote + "%" : "—"}）。`);
  else if (n.market === "jp" && L.src) {
    const who = coHolders.slice(0, 4).map(h => `${nmOf(h)}（${pct(h.ratio)}）`);
    lines.push(`親会社はなく、どこかの傘下ではない独立した会社です。${trustSum ? `上位の株主のうち ${pct(trustSum)} は信託銀行などの名義（年金や投資信託など機関投資家の持ち分）で、` : ""}${who.length ? `会社・銀行では${who.join("・")}が株を持っています。` : ""}`);
  }
  if (other.length) lines.push(`関係の深い株主: ${other.map(x => `**${nmOf(x)}**（${x.vote != null ? `議決権 ${x.vote}%` : pct(x.ratio)}）`).join("、")}。`);
  for (const x of cross) lines.push(`**${nmOf(x)}とは株を持ち合っています**。${me}が${x.rel === "holding" ? `${pct(x.ratio)}を持つ大株主` : `${x.vote != null ? `議決権の ${x.vote}% を持つ` : ""}${x.rel === "subsidiary" ? "子会社" : "関連会社"}`}で、${nmOf(x)}も${me}の株を ${pct(x.back.ratio)} 持っています。`);
  const lst = listed.filter(x => !cross.some(c => c.id === x.id));
  if (lst.length) lines.push(`上場している${lst.some(x => x.rel === "subsidiary") ? "子会社・" : ""}関連会社: ${lst.slice(0, 8).map(x => `**${nmOf(x)}**${x.vote ? `（${x.vote}%）` : ""}`).join("、")}${lst.length > 8 ? ` など ${lst.length}社` : ""}。`);
  const hd = holding.filter(x => !cross.some(c => c.id === x.id));
  if (hd.length) lines.push(`ほかに **${hd.length}社の上場会社の大株主**です（${hd.slice(0, 4).map(x => `${nmOf(x)} ${pct(x.ratio)}`).join("、")}${hd.length > 4 ? " など" : ""}）。`);
  if (G) {
    const ab = G.byC.filter(([c]) => c !== G.home);
    lines.push(`会社サイトの「グループ会社一覧」には **${G.n}社**（${G.home === "日本" ? "国内" : "本国"} ${G.dom}社・海外 ${G.abroad}社、海外は${ab.slice(0, 4).map(([c, k]) => `${c} ${k}`).join("・")}${ab.length > 4 ? ` など${ab.length}か国` : ""}）。${tot ? `連結子会社 ${tot}社との差は、${gc.why_gap ? "米国などで事業や案件ごとに作る会社が一覧に載らないためとみられます（推測）" : "一覧に主な会社しか載らないため"}。` : ""}`);
  } else if (tot || byBiz.length) {
    const top = byBiz.slice(0, 3).map(b => `${b.k} ${b.list.length}社${ccTxt(b.cc) && !/^日本\d+社$/.test(ccTxt(b.cc)) ? `（${ccTxt(b.cc)}）` : ""}`);
    lines.push(`${tot ? `連結子会社は **${tot}社**。` : ""}${byBiz.length ? `有報に名前が載る主な子会社 ${subs.length}社の内訳は、${top.join("、")}${byBiz.length > 3 ? " など" : ""}。` : ""}`);
  }
  const sim = (n.similar || []).filter(c => !c.cross).slice(0, 3), simX = (n.similar || []).filter(c => c.cross).slice(0, 3);
  if (sim.length) lines.push(`似ている会社は${sim.map(c => plainName(short(c.name))).join("・")}${simX.length ? `、${n.market === "jp" ? "米国" : "日本"}では${simX.map(c => plainName(short(c.name))).join("・")}` : ""}。`);
  return { G, gc, lines, segs, parent, other, cross, listed, holding, subs, byBiz, tot, totA, trust, trustSum, coHolders, H, nmOf, me };
}

// つながりの図: 左 = 株を持っている側、真ん中 = この会社と事業、右 = この会社が出資している側
function linkMap(O, n, F) {
  const box = (x, sub, extra = "") => `<${x.id ? `a href="#co=${x.id}"` : "span"} class="lm-node${extra}">${x.id ? `<i class="dot ${O.byId[x.id]?.mk || ""}"></i>` : ""}<b>${esc(F.nmOf(x))}</b>${sub ? `<em>${esc(sub)}</em>` : ""}</${x.id ? "a" : "span"}>`;
  const isX = x => F.cross.some(c => c.id === x.id), xTag = ' <span class="lm-x" title="お互いに株を持ち合っています">⇄ 持ち合い</span>';
  const left = [
    ...(F.parent ? [box(F.parent, `親会社${F.parent.vote ? `・議決権 ${F.parent.vote}%` : ""}`, " strong")] : []),
    ...F.other.map(x => box(x, `関係の深い株主・${x.vote != null ? `議決権 ${x.vote}%` : pct(x.ratio)}`)),
    ...F.coHolders.filter(h => !F.parent || h.id !== F.parent.id).slice(0, 6).map(h => box(h, `持ち株 ${pct(h.ratio)}`).replace("</em>", `</em>${isX(h) ? xTag : ""}`)),
    ...(F.trust.length ? [`<span class="lm-node faint"><b>信託銀行などの名義 ${F.trust.length}口</b><em>合わせて ${pct(F.trustSum)}（機関投資家の持ち分）</em></span>`] : []),
  ];
  const hold = F.holding.filter(x => !isX(x));
  const right = [
    ...F.listed.slice(0, 8).map(x => box(x, `${x.rel === "subsidiary" ? "子会社" : "関連会社"}${x.vote ? `・議決権 ${x.vote}%` : ""}`, " strong").replace("</em>", `</em>${isX(x) ? xTag : ""}`)),
    ...(F.listed.length > 8 ? [`<span class="lm-node faint"><b>ほか上場の関係会社 ${F.listed.length - 8}社</b><em>${esc(F.listed.slice(8).map(x => F.nmOf(x)).join("、"))}</em></span>`] : []),
    ...F.holding.filter(isX).map(x => box(x, `大株主・${pct(x.ratio)}`).replace("</em>", `</em>${xTag}`)),
    ...hold.slice(0, 5).map(x => box(x, `大株主・${pct(x.ratio)}`)),
    ...(hold.length > 5 ? [`<span class="lm-node faint"><b>ほか ${hold.length - 5}社の大株主</b><em>${esc(hold.slice(5).map(x => F.nmOf(x)).join("、"))}</em></span>`] : []),
    ...(n.market === "us" && n.links?.n_sub ? [`<span class="lm-node faint"><b>子会社 ${n.links.n_sub}社</b><em>10-K の子会社一覧（Exhibit 21）から</em></span>`] : []),
    ...(F.G ? [`<a class="lm-node faint" href="#gc-list" data-jump="gc-list"><b>グループ会社 ${F.G.n}社（会社サイトの一覧）→</b><em>${esc(F.G.byC.map(([c, k]) => `${c}${k}`).join("・"))}</em></a>`] : []),
    ...(F.G ? [] : F.byBiz).slice(0, 4).map(b => `<span class="lm-node faint"><b>${esc(b.k)}の子会社 ${b.list.length}社</b><em>${esc(Object.entries(b.cc).filter(([k]) => k !== "不明").map(([k, v]) => `${k}${v}`).join("・"))}${b.list.length ? `｜${esc(b.list.slice(0, 2).map(x => nfk(x.name).replace(/㈱|株式会社/g, "")).join("、"))}${b.list.length > 2 ? " など" : ""}` : ""}</em></span>`),
  ];
  const all = F.segs.reduce((s, x) => s + x.sales, 0);
  const seg = F.segs.length > 1 ? `<div class="lm-seg">${F.segs.map((s, i) => `<span style="flex:${Math.max(s.sales / all, 0.02)}" class="c${i % 5}" title="${esc(s.label)} ${pct(s.sales / all)}"></span>`).join("")}</div>
    <ul class="lm-legend">${F.segs.slice(0, 5).map((s, i) => `<li><i class="c${i % 5}"></i>${esc(s.label)} <b>${pct(s.sales / all)}</b></li>`).join("")}</ul>` : "";
  const col = (h, items, empty) => `<div class="lm-col"><h4>${h}</h4>${items.length ? items.join("") : `<p class="muted small">${empty}</p>`}</div>`;
  return `<div class="lm">
    ${col("株を持っている側", left, n.market === "us" ? "米国は 10-K に大株主の一覧がありません" : "大株主の一覧を取り出せていません")}
    <div class="lm-arrow" aria-hidden="true">→</div>
    <div class="lm-col lm-me"><h4>この会社</h4><div class="lm-center"><b>${esc(F.me)}</b><span>${esc(O.sectors[n.sector] || "")}${n.sub ? `・${esc(O.subs[n.sub] || "")}` : ""}</span>${F.tot ? `<span>連結子会社 ${esc(F.tot)}社</span>` : ""}</div>${seg ? `<h4>売上の内訳</h4>${seg}` : ""}</div>
    <div class="lm-arrow" aria-hidden="true">→</div>
    ${col("この会社が株を持っている側", right, "上場会社への出資や、子会社の記載は見つかりませんでした")}
  </div>`;
}

function relTab(O, n, ins, bizText, topics, gc) {
  const BASIS = { hand: "手で決めた分類", sic: "SEC の業種コードから", text: "事業の内容の言葉から自動で推定" };
  const F = linkFacts(O, n, ins, bizText, gc);
  const coLink = c => `<a class="chip" href="#co=${c.id}"><i class="dot ${c.market}"></i>${esc(nfk(short(c.name)))}</a>`;
  // 根拠の文: 同じ文の抜き出しが何度も並ばないよう、重なる文は1つにまとめる
  const ev = [];
  for (const b of n.business_ev) {
    const core = (b.quote || "").replace(/^…|…$/g, "");
    const mid = core.slice(Math.max(0, core.length / 2 - 15), core.length / 2 + 15);
    const hit = mid.length >= 20 && ev.find(e => e.core.includes(mid) || core.includes(e.core.slice(Math.max(0, e.core.length / 2 - 15), e.core.length / 2 + 15)));
    if (hit) hit.ids.push(b); else ev.push({ core, quote: b.quote, ids: [b] });
  }
  const ask = (q, l) => `<button type="button" class="chip" data-ask="${esc(q)}">${esc(l || q)}</button>`;
  const me = F.me, qs = [
    ...(topics || []).map(t => ask(t.kind === "abroad" ? `${me}の海外事業は？` : `${t.title}は？`, `深掘りまとめ「${t.title}」`)),
    ...F.cross.slice(0, 1).map(x => ask(`${me}と${F.nmOf(x)}の関係は？`)),
    ask(`${me}の株主構成は？`), ask(`${me}の子会社・グループ会社は？`), ask(`${me}の事業別の売上は？`),
  ];
  return `<h2>つながり</h2>
    <p class="muted">誰が株を持ち、この会社は何で稼ぎ、どこに出資しているかを1枚にしました。開示の原文から決まった手順で取り出しています。</p>
    ${linkMap(O, n, F)}
    ${F.lines.length ? `<div class="lm-sum"><h3>要するに</h3><ul>${F.lines.map(l => `<li>${md(l)}</li>`).join("")}</ul></div>` : ""}
    <p class="chips lm-ask"><span class="muted small">質問欄で深掘り</span>${qs.join("")}</p>
    ${gcHtml(F)}

    <h3>業種</h3><p class="chips">${relLink(O, "sec", n.sector)}${n.sub ? ` › ${relLink(O, "sub", n.sub)}` : ""} <a class="small" href="#sec=${n.sector}">${esc(O.sectors[n.sector])}の日米比較 →</a></p>
    ${n.sub ? `<p class="note">細分類は${BASIS[n.sub_basis] || ""}。</p>` : ""}
    ${F.segs.length ? `<h3>事業セグメント（${esc(n.segment_period || "")}、${esc(F.segs[0].unit || "")}）</h3>
      <div class="tbl-wrap"><table><thead><tr><th class="l">セグメント</th><th>売上</th><th>構成比</th><th>利益</th><th>利益率</th><th class="l">事業の種類</th></tr></thead><tbody>
      ${F.segs.map(s => `<tr><td class="l">${esc(s.label)}${s.label !== s.name ? `<br><span class="muted small">有報では「${esc(s.name)}」</span>` : ""}</td><td>${num(s.sales, 0)}</td><td>${s.share != null ? pct(s.share) : "—"}</td><td>${num(s.profit, 0)}</td>
        <td>${s.sales && s.profit != null ? pct(s.profit / s.sales) : "—"}</td><td class="l">${s.types.map(k => relLink(O, "biz", k)).join(" ") || "—"}</td></tr>`).join("")}</tbody></table></div>
      <p class="note">${n.segment_src?.by === "xbrl" ? `<a href="${esc(n.segment_src.url)}" target="_blank" rel="noopener">年次報告書</a>の XBRL から自動で取り出した数字です（売上はセグメント間の取引を含みます）。` : "特徴カードの手書きの数字です。"}${F.segs.some(s => s.label !== s.name) ? "かっこ内の中身は、特徴カードで原文から読み取ったものです。" : ""}</p>`
      : '<h3>事業セグメント</h3><p class="muted">セグメントごとの数字は開示されていません（事業が1つの会社など）。</p>'}
    <h3>営んでいる事業</h3>${n.business_ev.length ? `<p class="chips">${n.business_ev.map(b => relLink(O, "biz", b.id) + (b.main ? ` <a class="chip on" href="#rel=main:${b.id}" title="${n.main_by === "guess" ? "業種と事業の内容からの推定" : "売上が最大のセグメント"}">主力${n.main_by === "guess" ? "（推定）" : ""}</a>` : "")).join("")}</p>
      ${n.main_by === "segment" ? `<p class="note">「主力」は売上がいちばん大きいセグメント${F.segs[0] ? `（${esc(F.segs[0].label)}）` : ""}の名前から決めた種類です。</p>` : ""}
      <details><summary>判定の根拠（原文）</summary><ul class="points">${ev.map(e => `<li><b>${e.ids.map(b => esc(O.label("biz", b.id))).join("・")}</b><span>${esc(e.quote || "")}</span></li>`).join("")}</ul></details>`
      : '<p class="muted">事業の内容の抜き出しが短く、判定できませんでした。</p>'}
    ${groupHtml(O, n, F)}
    <h3>取り組みテーマ</h3>${n.themes.length ? `<ul class="points">${n.themes.map(t => `<li><b>${relLink(O, "theme", t.id)}</b><span>${esc(t.quote || "")}</span><em>${t.by === "card" ? "特徴カードと原文から" : t.by === "policy" ? "有報の「経営方針・対処すべき課題」から" : "原文から"}・言及 ${t.n} 回</em></li>`).join("")}</ul>`
      : '<p class="muted">年次報告書の抜き出しの中に、決まったテーマの言葉は見つかりませんでした。</p>'}
    <h3>似ている会社</h3>
    <p class="chips">${n.similar.filter(c => !c.cross).map(coLink).join("")}</p>
    <p class="chips"><span class="muted small">${n.market === "jp" ? "米国で近い会社" : "日本で近い会社"}</span>${n.similar.filter(c => c.cross).map(coLink).join("")}</p>
    <p class="note">同じ業種の中で、売上の規模・税引前利益率・ROE・自己資本比率・売上の伸び・事業の種類の重なりが近い順です。</p>
    ${n.doc?.url ? `<h3>出典</h3><p><a href="${esc(n.doc.url)}" target="_blank" rel="noopener">${esc(n.doc.desc || "年次報告書")}</a> <span class="muted">提出 ${esc(n.doc.filed || "")}</span></p>` : ""}
    <p class="note">事業の種類とテーマは、決まった言葉が原文に出てくるかで判定しています。言葉が出てくるだけで、主力とは限りません。</p>`;
}

// 会社サイトの「グループ会社一覧」を国・事業で並べる（有報には主な子会社の名前しか無いため）
function gcHtml(F) {
  const G = F.G, gc = F.gc;
  if (!G) return "";
  const mx = Math.max(...G.byC.map(x => x[1])), mb = Math.max(...G.byB.map(x => x[1]));
  const bars = (rows, m) => `<ul class="gc-bars">${rows.map(([k, v]) => `<li><span>${esc(k)}</span><i style="width:${(v / m * 100).toFixed(0)}%"></i><b>${v}</b></li>`).join("")}</ul>`;
  const byC = G.byC.map(([c]) => [c, gc.items.filter(x => x.country === c)]);
  return `<h3 id="gc-list">グループ会社の一覧（${G.n}社、会社サイトから）</h3>
    <p>有報には主な子会社の名前しか載らないので、${esc(F.me)}が自社サイトに出している「グループ会社一覧」を読み取りました。<b>${G.n}社</b>のうち海外が <b>${G.abroad}社</b>です。${F.tot ? `連結子会社は全部で ${esc(F.tot)}社${F.totA ? `・持分法の関連会社 ${esc(F.totA)}社` : ""}あり、一覧はその代表的な会社です。` : ""}</p>
    <div class="gc-grid"><div><h4 class="h-sub">国・地域</h4>${bars(G.byC, mx)}</div><div><h4 class="h-sub">事業</h4>${bars(G.byB, mb)}</div></div>
    ${gc.why_gap ? `<p class="note">${esc(gc.why_gap)}</p>` : ""}
    <details open><summary>${G.n}社の一覧（国・地域ごと）</summary><div class="tbl-wrap"><table><thead><tr><th class="l">会社</th><th class="l">事業</th><th class="l">何をしているか</th></tr></thead><tbody>
      ${byC.map(([c, xs]) => `<tr><th class="l" colspan="3">${esc(c)}（${xs.length}社）</th></tr>` + xs.map(x => `<tr><td class="l">${esc(x.name)}</td><td class="l">${esc(x.biz)}</td><td class="l">${esc(x.desc || "")}</td></tr>`).join("")).join("")}</tbody></table></div></details>
    <p class="note">出典: <a href="${esc(gc.source.url)}" target="_blank" rel="noopener">${esc(gc.source.label)}</a>（${esc(gc.read)} に読み取り）。${esc(gc.about)}</p>`;
}

// 親会社・大株主・子会社（有報の「関係会社の状況」「大株主の状況」、米国は 10-K の子会社一覧）
function groupHtml(O, n, F) {
  const L = n.links;
  if (!L || !L.src) return "";
  const RJ = { parent: "親会社", other_related: "その他の関係会社", subsidiary: "子会社", associate: "関連会社", holding: "大株主として出資" };
  const KJ = { trust: "信託・名義", company: "会社・団体", person: "個人", other: "その他" };
  const me = F.me, isX = id => F.cross.some(c => c.id === id);
  const nm = x => x.id ? `<a class="chip" href="#co=${x.id}"><i class="dot ${O.byId[x.id]?.mk || ""}"></i>${esc(F.nmOf(x))}</a>` : esc(nfk(x.name));
  const vote = x => x.vote != null ? `議決権 ${x.vote}%` : x.ratio != null ? `持ち株 ${pct(x.ratio)}` : "";
  const up = L.up || [], other = (L.down || []).filter(x => !x.id);
  const grp = up.find(x => x.id && x.rel === "parent")?.id || (F.listed.length ? n.id : null);
  return `<h3>グループと株主</h3>
    ${up.length ? `<p class="chips"><span class="muted small">${esc(me)}の親会社・関係の深い会社</span>${up.map(x => `${nm(x)} <span class="muted small">${[RJ[x.rel], vote(x)].filter(Boolean).join("・")}</span>`).join(" ")}</p>` : ""}
    ${F.listed.length ? `<p class="chips"><span class="muted small">${esc(me)}の上場子会社・関連会社</span>${F.listed.map(x => `${nm(x)} <span class="muted small">${RJ[x.rel]}${x.vote != null ? `・${x.vote}%` : ""}${isX(x.id) ? "・持ち合い" : ""}</span>`).join(" ")}</p>` : ""}
    ${F.holding.length ? `<p class="chips"><span class="muted small">${esc(me)}が大株主になっている上場会社（${esc(me)}の持ち株の割合）</span>${F.holding.map(x => `${nm(x)} <span class="muted small">${pct(x.ratio)}${isX(x.id) ? "・持ち合い" : ""}</span>`).join(" ")}</p>` : ""}
    ${grp ? `<p><a class="small" href="#rel=grp:${grp}">${esc(nfk(O.byId[grp]?.name || ""))}グループの上場会社を並べる →</a></p>` : ""}
    ${L.holders?.length ? `<h4 class="h-sub">${esc(me)}の大株主（上位${L.holders.length}名）</h4><div class="tbl-wrap"><table><thead><tr><th>順位</th><th class="l">大株主</th><th>持ち株の割合</th><th class="l">種類</th></tr></thead><tbody>
      ${L.holders.map(h => `<tr><td>${h.rank}</td><td class="l">${h.id ? nm(h) : `<span title="${esc(h.name)}">${esc(h.name.length > 34 ? h.name.slice(0, 33) + "…" : h.name)}</span>`}${h.id && isX(h.id) ? ' <span class="lm-x">⇄ 持ち合い</span>' : ""}</td><td>${h.ratio != null ? pct(h.ratio) : "—"}</td><td class="l">${KJ[h.kind] || ""}</td></tr>`).join("")}</tbody></table></div>` : ""}
    ${L.n_sub || L.n_assoc ? `<details><summary>${n.market === "jp" ? `有報に名前が載る主な子会社 ${L.n_sub}社・関連会社 ${L.n_assoc}社${F.tot ? `（連結子会社は全部で ${esc(F.tot)}社）` : ""}` : `10-K に載っている子会社 ${L.n_sub}社`}</summary>
      ${n.market === "jp" && F.byBiz.length ? `<div class="tbl-wrap"><table><thead><tr><th class="l">子会社</th><th>議決権</th><th class="l">事業</th><th class="l">国（名前から推定）</th></tr></thead><tbody>
        ${F.byBiz.flatMap(b => b.list).map(x => `<tr><td class="l">${esc(nfk(x.name))}</td><td>${x.vote != null ? x.vote + "%" : "—"}</td><td class="l">${esc(nfk(x.business || ""))}</td><td class="l">${esc(coCountry(x.name) || "—")}</td></tr>`).join("")}</tbody></table></div>`
        : `<p class="small">${other.slice(0, 60).map(x => `${esc(nfk(x.name))}${x.vote != null ? `（${x.vote}%）` : ""}`).join("、")}</p>`}</details>` : ""}
    <p class="note">${n.market === "jp" ? "有報の「関係会社の状況」「大株主の状況」から" : "10-K の Exhibit 21（子会社の一覧）から"}自動で取り出し、上場会社どうしは名前を突き合わせてつないでいます。<a href="${esc(L.src.exhibit || L.src.url)}" target="_blank" rel="noopener">原文</a>（提出 ${esc(L.src.filed || "")}）${n.market === "jp" ? "。有報に名前が載るのは主な子会社だけです。信託銀行などの「信託口」は投資家の名義で、その会社自身の持ち株ではありません。" : "。米国は大株主の一覧がありません。"}</p>`;
}

// #rel=biz:housing+sec:2050 のように、つながりを掛け合わせて会社を探す（日米の全業種）
const REL_MAX = 60; // 国ごとに表に出す社数（売上の大きい順）
async function renderRel(q) {
  clearCharts();
  $("#app").innerHTML = '<p class="muted">読み込み中…</p>';
  const O = await loadOnto();
  if (!O) { $("#app").innerHTML = '<p>つながりのデータはまだありません。 <a href="#">入口へ戻る</a></p>'; return; }
  const conds = decodeURIComponent(q || "").split("+").map(x => x.split(":")).filter(([k, v]) => REL_KIND[k] && O.label(k, v));
  const has = (c, [k, v]) => k === "grp" ? c.id === v || (c.par || []).includes(v) || (O.byId[v]?.kids || []).includes(c.id) : k === "sec" ? c.s === v : k === "sub" ? c.sub === v : k === "biz" ? c.business.includes(v) : k === "main" ? c.main_business.includes(v) : v in c.t;
  const rows = O.companies.filter(c => mkOn(c.mk) && conds.every(x => has(c, x)));
  const key = conds.map(x => x.join(":"));
  // 業種・細分類は1つだけ（選び直すと入れ替わる）。細分類は建設業のもの
  const toggle = (k, v) => {
    const id = `${k}:${v}`;
    if (key.includes(id)) return "#rel=" + key.filter(x => x !== id && !(k === "sec" && x.startsWith("sub:"))).join("+");
    const keep = key.filter(x => !(k === "sec" && (x.startsWith("sec:") || x.startsWith("sub:"))) && !(k === "sub" && x.startsWith("sub:")));
    return "#rel=" + [...keep, ...(k === "sub" && !keep.includes("sec:2050") ? ["sec:2050"] : []), id].join("+");
  };
  const count = (k, v) => rows.filter(c => has(c, [k, v])).length;
  const title = conds.length ? conds.map(([k, v]) => (k === "main" ? "主力が" : "") + O.label(k, v)).join(" × ") : `${mkLabel()}の上場企業のつながり`;
  document.title = `${title} | ${SITE}`;
  const yen = c => toYen(c.rev, c.cur);
  const list = mk => rows.filter(c => c.mk === mk).sort((a, b) => (yen(b) ?? -1) - (yen(a) ?? -1));
  const secCol = !key.some(x => x.startsWith("sec:")), subCol = key.includes("sec:2050") && !key.some(x => x.startsWith("sub:"));
  const table = mk => {
    const all = list(mk), r = all.slice(0, REL_MAX);
    return `<div class="panel"><h2 class="h-sm">${mkt(mk)} ${all.length.toLocaleString()}社</h2>${r.length ? `<div class="tbl-wrap"><table>
    <thead><tr><th class="l">会社</th>${secCol ? '<th class="l">業種</th>' : subCol ? '<th class="l">細分類</th>' : ""}<th>売上</th><th>${mk === "us" ? "税引前利益率" : "利益率"}</th><th>ROE</th></tr></thead><tbody>
    ${r.map(c => `<tr class="link" data-id="${c.id}"><td class="l"><a href="#co=${c.id}">${esc(short(c.name))}</a></td>${secCol ? `<td class="l">${esc(O.sectors[c.s])}</td>` : subCol ? `<td class="l">${esc(O.subs[c.sub] || "")}</td>` : ""}
      <td>${moneyCell(c.rev, c.cur, mk === "jp" ? "JPY" : "USD")}</td><td>${pct(c.m)}</td><td>${pct(c.roe)}</td></tr>`).join("")}</tbody></table></div>
    ${all.length > r.length ? `<p class="note">売上の大きい順に ${r.length}社を表示（ほか ${(all.length - r.length).toLocaleString()}社）。条件を足すと絞り込めます。</p>` : ""}` : '<p class="muted">該当なし</p>'}</div>`;
  };
  const SRC = { sec: O.sectors, sub: O.subs, main: O.business_types, biz: O.business_types, theme: O.themes };
  const facet = kind => {
    const chips = Object.keys(SRC[kind]).map(k => ({ k, on: key.includes(`${kind}:${k}`), n: count(kind, k) })).filter(x => x.n || x.on);
    if (kind !== "sec" && kind !== "sub") chips.sort((a, b) => b.on - a.on || b.n - a.n);
    return chips.length ? `<div class="facet"><span class="muted small">${REL_KIND[kind]}</span><p class="chips">${chips.map(({ k, on, n }) =>
      `<a class="chip${on ? " on" : ""}" href="${toggle(kind, k)}" aria-pressed="${on}">${esc(SRC[kind][k])} <span class="muted">${n.toLocaleString()}</span></a>`).join("")}</p></div>` : "";
  };
  const med = (mk, f) => median(rows.filter(c => c.mk === mk && (yen(c) ?? 0) >= 1e10).map(f));
  $("#app").innerHTML = `
    <nav class="crumb"><a href="#">← 入口</a><span>/ <a href="#rel=">つながり</a> /</span><span>${esc(title)}</span></nav>
    <section class="ind-hero"><h1>${esc(title)}</h1>
      <p class="lead">${mkLabel()}の上場企業 ${O.companies.filter(c => mkOn(c.mk)).length.toLocaleString()}社のうち ${rows.length.toLocaleString()}社。業種・事業・取り組みのチップを押して、条件を足したり外したりできます（例: 業種「銀行業」× テーマ「AI 活用」）。</p></section>
    <section class="panel">${facet("sec")}${key.includes("sec:2050") || key.some(x => x.startsWith("sub:")) ? facet("sub") : ""}${facet("main")}${facet("biz")}${facet("theme")}</section>
    ${rows.length ? `<section class="cmp"><div class="panel"><span class="muted small">利益率の中央値（売上100億円以上）</span><div class="vs">${vsHtml(m => pct(med(m, c => c.m)))}</div></div>
      <div class="panel"><span class="muted small">ROE の中央値（売上100億円以上）</span><div class="vs">${vsHtml(m => pct(med(m, c => c.roe)))}</div></div></section>` : ""}
    <section class="ranks${MK === "all" ? " two" : ""}">${mkList().map(table).join("")}</section>
    <p class="note">業種は東証33業種（米国は SEC の業種コードを読み替え）。事業の種類・テーマは、年次報告書の「事業の内容」と DX に触れた文に決まった言葉が出てくるかで自動判定し、業種から当然営む事業（銀行なら預金・貸出など）を足しています。主力は売上が最大の事業セグメント（取れない会社は業種と事業の内容から推定）。建設業の細分類は、重点38社のハウスメーカー・プラントだけ手で分類。利益率は税引前利益率（無ければ営業利益率）。辞書は <a href="data/onto/schema.json" target="_blank">schema.json</a>、知識グラフは <a href="data/onto/graph/schema.jsonld" target="_blank">graph/</a>（JSON-LD、業種ごと）。</p>`;
  $$("tr.link").forEach(tr => tr.onclick = e => { if (e.target.tagName !== "A") location.hash = "co=" + tr.dataset.id; });
  window.scrollTo(0, 0);
}

// ================================================================ 起動
function route() {
  const h = location.hash.slice(1);
  let m;
  if ((m = h.match(/^co=(TW_\w+)/))) return renderTw(m[1]);
  if ((m = h.match(/^co=(EU_\w+)/))) return renderEu(m[1]);
  if (MK === "tw" && /^(fc|ind=|sec=|rel=|all$|list$|map$)/.test(h)) return renderTwList(h);
  if (MK === "eu" && /^(fc|ind=|sec=|rel=|all$|list$|map$)/.test(h)) return renderEuList(h);
  if ((m = h.match(/^co=([\w.-]+)(?:&t=(\w+))?/))) { if (m[2]) coState.want = m[2]; renderCompany(m[1]); }
  else if ((m = h.match(/^fc(?:=(.*))?$/))) renderForecast(m[1] ? decodeURIComponent(m[1]) : "");
  else if ((m = h.match(/^ind=(\w+)/))) renderIndustry(m[1]);
  else if ((m = h.match(/^sec=(\d+)/))) renderSector(m[1]);
  else if ((m = h.match(/^rel=(.*)/))) renderRel(m[1]);
  else if ((m = h.match(/^sim=([\w.-]+)(?:&q=(.*))?/))) renderSim(m[1], m[2] ? decodeURIComponent(m[2]) : null);
  else if ((m = h.match(/^ma(?:=(.*))?$/))) renderMA(m[1] ? decodeURIComponent(m[1]) : "");
  else if (h === "all") renderAll();
  else if (h === "list") renderList();
  else if (h === "map") renderMap();
  else renderHome();
}

(async () => {
  // forecast.js・ma.js などは後から読み込まれるので、そろってから画面を出す（データが先に届くと、まだ無い関数を呼んで止まる）
  const ready = document.readyState === "complete" ? null : new Promise(ok => document.addEventListener("DOMContentLoaded", ok, { once: true }));
  [INDEX] = await Promise.all([getJSON("data/index.json"), fxReady, ready]);
  if (!INDEX) { $("#app").innerHTML = '<p>データがまだありません。GitHub Actions の「決算データの更新」を実行してください。</p>'; return; }
  DIGEST = (await getJSON("data/insight/digest.json")) || {};
  $("#updated").textContent = `データ更新 ${INDEX.updated.slice(0, 10)}`;
  drawMkSwitch();
  window.addEventListener("hashchange", route);
  route();
})();
