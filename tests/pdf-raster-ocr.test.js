/**
 * Scanned-PDF OCR (Bulk 1) — image-only PDFs are rasterised page by
 * page (MuPDF) and OCR'd; text PDFs keep the embedded-text fast path.
 * PDF_OCR_MAX_PAGES is pinned to 1 here so truncation is exercised.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-pdf-raster-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin";
process.env.RATE_LIMIT_MAX = "1000";
process.env.PDF_OCR_MAX_PAGES = "1";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { rasterizePdfPages, pdfPageCount } = require("../src/modules/ocr-processing/pdf-raster");
const { app, getScheduler } = require("../app");

const SAMPLES = path.join(__dirname, "..", "samples");

let server;
let base;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { await getScheduler().terminate(); } catch {}
  try { fs.unlinkSync(tmpUsers); } catch {}
});

async function makeTextImagePng() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="60" y="230" font-family="Arial, sans-serif" font-size="120" fill="black">Hello DocuCore</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Image-only (scanned-style) PDF with `pages` identical text pages. */
async function makeScannedPdf(pages = 2) {
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(await makeTextImagePng());
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage([900, 300]);
    page.drawImage(image, { x: 0, y: 0, width: 900, height: 300 });
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

async function postOcr(buffer, filename, extra = {}) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "application/pdf" }), filename);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return fetch(base + "/ocr", { method: "POST", body: form });
}

describe("pdf-raster module (unit)", () => {
  it("counts pages and rasterises the scanned Arabic sample to PNG", async () => {
    const buf = fs.readFileSync(path.join(SAMPLES, "scan-arabic.pdf"));
    assert.strictEqual(await pdfPageCount(buf), 1);
    const raster = await rasterizePdfPages(buf, { maxPages: 10, scale: 2 });
    assert.strictEqual(raster.available, true);
    assert.strictEqual(raster.pageCount, 1);
    assert.strictEqual(raster.pages.length, 1);
    assert.strictEqual(raster.pages[0].page, 1);
    assert.strictEqual(raster.pages[0].png.subarray(0, 4).toString("hex"), "89504e47");
    const meta = await sharp(raster.pages[0].png).metadata();
    assert.ok(meta.width > 800 && meta.height > 0, `unexpected raster size ${meta.width}x${meta.height}`);
  });
  it("honours maxPages and flags truncation", async () => {
    const pdf = await makeScannedPdf(2);
    const capped = await rasterizePdfPages(pdf, { maxPages: 1, scale: 1 });
    assert.strictEqual(capped.pageCount, 2);
    assert.strictEqual(capped.pages.length, 1);
    assert.strictEqual(capped.truncated, true);
    const full = await rasterizePdfPages(pdf, { maxPages: 10, scale: 1 });
    assert.strictEqual(full.pages.length, 2);
    assert.strictEqual(full.truncated, false);
  });
  it("reports an error instead of throwing for non-PDF input", async () => {
    const raster = await rasterizePdfPages(Buffer.from("not a pdf at all"));
    assert.strictEqual(raster.pages.length, 0);
    assert.strictEqual(raster.pageCount, 0);
    assert.ok(raster.error, "error message surfaced");
  });
});

describe("POST /ocr PDF handling", () => {
  it("text PDF keeps the embedded fast path with a real page count", { timeout: 120000 }, async () => {
    const buf = fs.readFileSync(path.join(SAMPLES, "text-en-fr.pdf"));
    const res = await postOcr(buf, "text-en-fr.pdf", { lang: "eng" });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ocrMode, "embedded");
    assert.strictEqual(body.pages, 1);
    assert.match(body.text, /Hello DocuCore/);
    assert.match(body.text, /Bonjour tout le monde/);
  });
  it("scanned Arabic PDF is rasterised and OCR'd (previously empty)", { timeout: 300000 }, async () => {
    const buf = fs.readFileSync(path.join(SAMPLES, "scan-arabic.pdf"));
    const res = await postOcr(buf, "scan-arabic.pdf", { lang: "ara" });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ocrMode, "raster");
    assert.strictEqual(body.pages, 1);
    assert.ok((body.text.match(/[\u0600-\u06FF]/g) || []).length > 0, `expected Arabic text, got: ${body.text.slice(0, 120)}`);
    assert.strictEqual(body.pageResults.length, 1);
    assert.ok(body.pageResults[0].textLength > 0);
    assert.ok(body.confidence > 0);
  });
  it("two-page scanned PDF reports both pages but truncates OCR at PDF_OCR_MAX_PAGES=1", { timeout: 300000 }, async () => {
    const pdf = await makeScannedPdf(2);
    const res = await postOcr(pdf, "scanned-2pg.pdf", { lang: "eng" });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ocrMode, "raster");
    assert.strictEqual(body.pages, 2);
    assert.strictEqual(body.pageResults.length, 1, "OCR capped at 1 page by env");
    assert.strictEqual(body.truncated, true);
    assert.match(body.text, /hello/i);
  });
  it("scanned PDF supports format=txt output", { timeout: 300000 }, async () => {
    const pdf = await makeScannedPdf(1);
    const res = await postOcr(pdf, "scanned-1pg.pdf", { lang: "eng", format: "txt" });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/plain/);
    assert.match(await res.text(), /hello/i);
  });
});

describe("POST /ocr/batch scanned PDF", () => {
  it("raster OCRs scanned PDFs in batch too", { timeout: 300000 }, async () => {
    const pdf = await makeScannedPdf(1);
    const form = new FormData();
    form.append("files", new Blob([pdf], { type: "application/pdf" }), "batch-scanned.pdf");
    form.append("lang", "eng");
    const res = await fetch(base + "/ocr/batch", { method: "POST", body: form });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.results.length, 1);
    assert.strictEqual(body.results[0].ocrMode, "raster");
    assert.match(body.results[0].text, /hello/i);
  });
});
