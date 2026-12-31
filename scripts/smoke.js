// 画面の点検: 変わった深掘りの会社ページ・深掘りまとめのカードを実際に開き、質問欄が答えることを確かめる。
// 画面のコードや、深掘り以外のデータが変わったときは、主な画面・会社ページの全タブ・代表的な質問もひととおり開く（スマホの幅でも見る）。
//   node scripts/smoke.js <「状態<TAB>ファイル名」の一覧>   （playwright か playwright-core が要る）
const fs = require("fs"), http = require("http"), path = require("path");
let pw; try { pw = require("playwright-core"); } catch { pw = require("playwright"); }
const ROOT = path.join(__dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const MAX = 30; // 一度に開く会社・カードの上限

const files = fs.readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean).map(l => l.split("\t")).filter(([s]) => s !== "removed").map(([, f]) => f);
const ids = dir => files.map(f => f.match(new RegExp(`^data/${dir}/([\\w-]+)\\.json$`))?.[1]).filter(i => i && i !== "index").slice(0, MAX);
const DAILY = /^data\/(deep|topic|groupco)\/|\.md$/; // 毎日の深掘りだけなら、その会社・カードだけ見れば足りる
const full = files.some(f => !DAILY.test(f));
const read = f => JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));

const server = http.createServer((q, r) => {
  const f = path.join(ROOT, decodeURIComponent(q.url.split("?")[0]).replace(/\/$/, "/index.html"));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(r);
});

(async () => {
  await new Promise(ok => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await pw.chromium.launch(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {});
  const page = await browser.newPage();
  // 外のフォントなどは読まない（点検の結果を外のサイトに左右されないため）
  await page.route(u => !u.href.startsWith(base), r => r.abort());
  const bad = [], errs = [];
  page.on("pageerror", e => errs.push(e.message));
  // 画面側で受け止めて console.error に出しただけのエラーも見逃さない（読み込めなかったファイルの知らせは除く）
  page.on("console", m => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) errs.push(m.text().split("\n")[0]); });
  const flat = s => String(s || "").replace(/\s+/g, "");
  const check = async (name, fn) => {
    if (bad.length >= 10) return; // 大きく壊れているときは、残りを待たずに終える
    errs.length = 0;
    let why = "";
    try { why = await fn() || ""; } catch (e) { why = e.message.split("\n")[0]; }
    if (errs.length) why += ` 画面のエラー: ${errs.join(" / ")}`;
    console.log(`${why ? "NG" : "OK"} ${name}${why ? " … " + why : ""}`);
    if (why) bad.push(name);
  };
  const ask = q => page.evaluate(async q => { const r = await answerQuestion(q, {}, {}); return { a: r.a || "", html: r.html || "" }; }, q);
  const sees = text => page.waitForFunction(t => document.body.innerText.replace(/\s+/g, "").includes(t), flat(text), { timeout: 20000 });

  // 画面が出そろうのを待ち、空の画面・書き損じ（undefined など）・横へのはみ出しを探す
  const settle = async () => {
    let last = "";
    for (let i = 0, same = 0; i < 80 && same < 3; i++) {
      const t = await page.evaluate(() => document.querySelector("#app").innerText);
      same = t === last && !/読み込み中|調べています/.test(t) ? same + 1 : 0; last = t;
      await page.waitForTimeout(150);
    }
    if (last.length < 80) return `画面がほぼ空（${last.length}文字）`;
    const odd = last.match(/.{0,20}(undefined|NaN|\[object Object\]|うまく集計できませんでした).{0,20}/);
    if (odd) return `おかしな表示「${odd[0]}」`;
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    return over > 2 ? `横に ${over}px はみ出している` : "";
  };
  const open = async hash => { await page.goto("about:blank"); await page.goto(base + hash); await page.waitForFunction(() => typeof answerQuestion === "function"); return settle(); };
  async function wholeSite() {
    const unlisted = Object.values(read("data/u/unlisted.json")).flat().find(c => c?.id)?.id;
    const cos = ["JP_1928", "JP_7203", "US_DHI", unlisted, "TW_2317", "EU_213800WFQ334R8UXUG83"].filter(Boolean); // 重点・深掘りのある大手・米国・非上場・台湾・欧州（ヴァンシ）
    const screens = ["", "#ma", "#ma=cases", "#fc", "#all", "#rel=", "#map", "#list", "#ind=gc", "#ind=home", "#sec=2050", "#sim=JP_1928"];
    for (const [label, width, height] of [["PC", 1280, 900], ["スマホ", 390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const h of screens) await check(`${label} 画面 ${h || "トップ"}`, () => open(h));
      for (const id of cos) {
        await check(`${label} 会社ページ ${id}`, () => open(`#co=${id}`));
        for (const t of await page.$$eval("[data-tab]", b => b.map(x => x.dataset.tab)))
          await check(`${label} 会社ページ ${id} のタブ ${t}`, async () => { await page.click(`[data-tab="${t}"]`); return settle(); });
      }
    }
    await open("");
    const qs = [...await page.evaluate(() => EXAMPLES), "トヨタ自動車の売上は？", "積水ハウスの大株主は？", "買収されやすい建設会社は？", "積水ハウスを買収するには？", "3年後に伸びそうな業界は？", "台湾の半導体で利益率が高い会社は？", "鴻海の買い手候補は？", "欧州の建設業で売上が大きい会社は？", "ヴァンシの買収先候補は？"];
    for (const q of qs) await check(`質問「${q}」`, async () => {
      const r = await ask(q);
      return /^ごめんなさい|データを読み込めませんでした/.test(r.a) || !(r.a || r.html) ? `答えられない: ${r.a.slice(0, 40)}` : /undefined|NaN|\[object Object\]/.test(r.a) ? `おかしな答え: ${r.a.slice(0, 80)}` : "";
    });
  }

  await check("トップ画面", async () => { await page.goto(base); await page.waitForFunction(() => typeof answerQuestion === "function"); });
  for (const q of ["どの業界が元気？", "人手不足に取り組む会社は？"])
    await check(`質問「${q}」`, async () => { const r = await ask(q); return r.a || r.html ? "" : "答えが空"; });
  for (const id of ids("deep")) {
    const d = read(`data/deep/${id}.json`);
    await check(`${d.name} の中計・DXタブ`, async () => {
      await page.goto("about:blank"); await page.goto(`${base}#co=${id}&t=plan`); await sees(d.headline);
    });
    await check(`質問「${d.name}の中計は？」`, async () => {
      const r = await ask(`${d.name}の中計は？`);
      const want = flat(d.plan?.name || d.no_plan).slice(0, 20); // 会社名は「HD」などに縮むので、中計の名前（無い会社はその説明）で見る
      return flat(r.a + r.html).replace(/&amp;/g, "&").includes(want) ? "" : `別の答え: ${r.a.slice(0, 60)}`;
    });
    if (d.ma) await check(`質問「${d.name}の過去の買収は？」`, async () => {
      const r = await ask(`${d.name}の過去の買収は？`);
      return flat(r.a).includes(flat(d.ma.style).slice(0, 20)) ? "" : `別の答え: ${r.a.slice(0, 60)}`;
    });
  }
  for (const id of ids("topic")) {
    const d = read(`data/topic/${id}.json`);
    await check(`深掘りまとめ ${d.title}`, async () => {
      const r = await page.evaluate(async id => {
        const meta = (await loadTopics()).find(c => c.id === id), card = await getJSON(`data/topic/${id}.json`);
        return meta && card && ansTopic(card, await parseQuestion(card.title), []);
      }, id);
      return r?.html ? "" : "カードの答えを組み立てられない";
    });
  }
  if (full) await wholeSite();
  await browser.close(); server.close();
  if (bad.length) { console.error(`NG ${bad.length}件`); process.exit(1); }
  console.log("画面の点検 OK");
})();
