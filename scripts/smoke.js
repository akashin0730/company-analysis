// 画面の点検: 変わった深掘りの会社ページ・深掘りまとめのカードを実際に開き、質問欄が答えることを確かめる。
//   node scripts/smoke.js <「状態<TAB>ファイル名」の一覧>   （playwright か playwright-core が要る）
const fs = require("fs"), http = require("http"), path = require("path");
let pw; try { pw = require("playwright-core"); } catch { pw = require("playwright"); }
const ROOT = path.join(__dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const MAX = 30; // 一度に開く会社・カードの上限

const files = fs.readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean).map(l => l.split("\t")).filter(([s]) => s !== "removed").map(([, f]) => f);
const ids = dir => files.map(f => f.match(new RegExp(`^data/${dir}/([\\w-]+)\\.json$`))?.[1]).filter(i => i && i !== "index").slice(0, MAX);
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
  const flat = s => String(s || "").replace(/\s+/g, "");
  const check = async (name, fn) => {
    errs.length = 0;
    let why = "";
    try { why = await fn() || ""; } catch (e) { why = e.message.split("\n")[0]; }
    if (errs.length) why += ` 画面のエラー: ${errs.join(" / ")}`;
    console.log(`${why ? "NG" : "OK"} ${name}${why ? " … " + why : ""}`);
    if (why) bad.push(name);
  };
  const ask = q => page.evaluate(async q => { const r = await answerQuestion(q, {}, {}); return { a: r.a || "", html: r.html || "" }; }, q);
  const sees = text => page.waitForFunction(t => document.body.innerText.replace(/\s+/g, "").includes(t), flat(text), { timeout: 20000 });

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
  await browser.close(); server.close();
  if (bad.length) { console.error(`NG ${bad.length}件`); process.exit(1); }
  console.log("画面の点検 OK");
})();
