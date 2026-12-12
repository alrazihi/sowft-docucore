const fs = require("fs");
const path = require("path");

const BASE = process.env.BASE || "http://localhost:5000";
const dir = __dirname;

function blobFor(file) {
  const type = file.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/png";
  return new Blob([fs.readFileSync(path.join(dir, file))], { type });
}

async function postOcr(file, lang) {
  const fd = new FormData();
  fd.append("file", blobFor(file), file);
  fd.append("lang", lang);
  const t0 = Date.now();
  const res = await fetch(`${BASE}/ocr`, {
    method: "POST",
    body: fd,
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { file, lang, status: res.status, ms: Date.now() - t0, body: json ?? text };
}

async function postBatch(files, lang) {
  const fd = new FormData();
  for (const f of files) {
    fd.append("files", blobFor(f), f);
  }
  fd.append("lang", lang);
  const t0 = Date.now();
  const res = await fetch(`${BASE}/ocr/batch`, {
    method: "POST",
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { files, lang, status: res.status, ms: Date.now() - t0, body: json ?? text };
}

(async () => {
  const cases = [
    ["english.png", "eng"],
    ["french.png", "fra"],
    ["arabic.png", "ara"],
    ["mixed-en-ar.png", "eng+ara"],
    ["text-en-fr.pdf", "eng"],
    ["scan-arabic.pdf", "ara"],
  ];
  const results = [];
  for (const [file, lang] of cases) {
    process.stdout.write(`testing ${file} lang=${lang} ... `);
    try {
      const r = await postOcr(file, lang);
      results.push(r);
      console.log(`HTTP ${r.status} in ${r.ms}ms`);
    } catch (e) {
      results.push({ file, lang, status: null, error: String(e) });
      console.log(`FAILED ${e}`);
    }
  }
  process.stdout.write("testing batch [english.png, french.png, arabic.png] lang=eng+ara+fra ... ");
  try {
    const b = await postBatch(["english.png", "french.png", "arabic.png"], "eng+ara+fra");
    results.push({ batch: true, ...b });
    console.log(`HTTP ${b.status} in ${b.ms}ms`);
  } catch (e) {
    results.push({ batch: true, error: String(e) });
    console.log(`FAILED ${e}`);
  }
  fs.writeFileSync(path.join(dir, "TEST-RESULTS.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
})();
