/**
 * OCR zones / pre-processing / post-processing tests.
 *
 * Covers the ocr-processing engines (deskew estimation, Otsu threshold,
 * projection-profile zone detection, entity extraction, replacements)
 * and the HTTP surface in app.js: POST /ocr with `preprocess`,
 * `postprocess`, `zones` (inline / "auto" / zoneSet) options,
 * POST /ocr/zones/detect, and /api/v1/ocr/zone-sets CRUD.
 */
process.env.API_KEYS = process.env.API_KEYS || "zones-test-key";
process.env.RBAC_ASSIGNMENTS = process.env.RBAC_ASSIGNMENTS || "zones-test-key=admin";
process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "1000";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { app, getScheduler } = require("../app");
const { otsuThreshold, estimateSkewAngle } = require("../src/modules/ocr-processing/pixel-ops");
const { preprocessImageBuffer } = require("../src/modules/ocr-processing/preprocess");
const { extractEntities, applyPostProcessing } = require("../src/modules/ocr-processing/postprocess");
const { detectTextZones } = require("../src/modules/ocr-processing/zone-detect");
const zonesModule = require("../src/modules/ocr-processing/zones");

async function makeTextPng(texts, { width = 1600, height = 1000, fontSize = 100 } = {}) {
  const body = texts
    .map((t) => `<text x="${t.x}" y="${t.y}" font-family="Arial, sans-serif" font-size="${t.size || fontSize}" fill="black">${t.text}</text>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="100%" height="100%" fill="white"/>${body}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function twoBlockPng() {
  return makeTextPng([
    { x: 100, y: 200, text: "Invoice Header Text" },
    { x: 100, y: 800, text: "Total Due Amount" },
  ]);
}

describe("ocr-processing engines (unit)", () => {
  it("otsuThreshold separates black/white halves", () => {
    const gray = new Uint8Array(200);
    gray.fill(255, 100);
    const t = otsuThreshold(gray);
    assert.ok(t >= 0 && t < 255, `threshold ${t} must split 0/255`);
  });

  it("estimateSkewAngle returns the correction for a +5deg image", async () => {
    const upright = await makeTextPng(
      [
        { x: 80, y: 180, text: "Deskew Probe Line One" },
        { x: 80, y: 340, text: "Second Line Follows" },
      ],
      { width: 1600, height: 500, fontSize: 110 }
    );
    const skewed = await sharp(upright).rotate(5, { background: "#ffffff" }).png().toBuffer();
    const { data, info } = await sharp(skewed)
      .resize({ width: 800, withoutEnlargement: true })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const correction = estimateSkewAngle(data, info.width, info.height);
    assert.ok(Math.abs(correction - -5) <= 1.5, `expected correction near -5, got ${correction}`);
  });

  it("preprocessImageBuffer applies threshold/invert/denoise steps", async () => {
    const img = await twoBlockPng();
    const { buffer, steps } = await preprocessImageBuffer(img, { threshold: "auto", invert: true, denoise: 3 });
    assert.ok(steps.some((s) => s.startsWith("threshold(")), `steps: ${steps}`);
    assert.ok(steps.includes("invert"), `steps: ${steps}`);
    assert.ok(steps.some((s) => s.startsWith("median(")), `steps: ${steps}`);
    const meta = await sharp(buffer).metadata();
    assert.ok(meta.width >= 1024, "output must be a decodable image");
  });

  it("detectTextZones finds separate zones for separated text blocks", async () => {
    const img = await twoBlockPng();
    const { zones, width } = await detectTextZones(img);
    assert.strictEqual(width, 1600);
    assert.ok(zones.length >= 2, `expected >=2 zones, got ${zones.length}`);
    assert.ok(zones[0].y < 0.4, `first zone should be in top half, y=${zones[0].y}`);
    assert.ok(zones[zones.length - 1].y > 0.6, "last zone should be in bottom half");
    for (const z of zones) {
      assert.ok(z.x + z.width <= 1.0001 && z.y + z.height <= 1.0001, `zone out of bounds: ${JSON.stringify(z)}`);
    }
  });

  it("extractEntities finds emails, amounts, dates, phones", () => {
    const e = extractEntities("Mail a@b.com or visit www.example.com. Pay $1,234.56 by 2026-01-31. Call +1 555 000 1234. Discount 25%");
    assert.deepStrictEqual(e.emails, ["a@b.com"]);
    assert.ok(e.amounts.some((a) => a.includes("1,234.56")), `amounts: ${e.amounts}`);
    assert.ok(e.dates.includes("2026-01-31"), `dates: ${e.dates}`);
    assert.ok(e.phones.length >= 1, `phones: ${e.phones}`);
    assert.ok(e.percentages.includes("25%"), `percentages: ${e.percentages}`);
  });

  it("applyPostProcessing filters low-confidence words and applies replacements", () => {
    const out = applyPostProcessing(
      { text: "Hello  wurld", words: [{ text: "Hello", confidence: 92 }, { text: "wurld", confidence: 15 }] },
      { minWordConfidence: 50, replacements: [{ pattern: "Hello", replacement: "Hi" }], collapseWhitespace: true }
    );
    assert.strictEqual(out.text, "Hi");
    assert.strictEqual(out.words.length, 1);
  });

  it("zone registry validates geometry and enforces unique names", () => {
    zonesModule.clearZoneSets();
    assert.throws(() => zonesModule.validateZones([{ x: 0.9, y: 0, width: 0.5, height: 0.2 }]), /right edge/);
    const set = zonesModule.createZoneSet({
      name: "unit-invoice",
      zones: [{ name: "header", x: 0, y: 0, width: 1, height: 0.3 }],
    });
    assert.strictEqual(zonesModule.getZoneSet(set.id).name, "unit-invoice");
    assert.strictEqual(zonesModule.getZoneSet("unit-invoice").id, set.id);
    assert.throws(
      () => zonesModule.createZoneSet({ name: "unit-invoice", zones: [{ x: 0, y: 0, width: 1, height: 0.3 }] }),
      /already exists/
    );
    assert.strictEqual(zonesModule.deleteZoneSet(set.id), true);
    assert.strictEqual(zonesModule.getZoneSet(set.id), null);
  });
});

describe("OCR zones/pre/post (real HTTP)", () => {
  let server;
  let base;

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
      await getScheduler().terminate();
    } catch (err) {
      // No worker created.
    }
  });

  async function postOcr(buffer, filename, fields = {}) {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: filename.endsWith(".pdf") ? "application/pdf" : "image/png" }), filename);
    form.append("lang", fields.lang || "eng");
    for (const [k, v] of Object.entries(fields)) {
      if (k !== "lang") form.append(k, v);
    }
    const res = await fetch(`${base}/ocr`, { method: "POST", body: form });
    return { status: res.status, body: await res.json() };
  }

  it("POST /ocr/zones/detect returns zones for a two-block image", async () => {
    const png = await twoBlockPng();
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "two-block.png");
    const res = await fetch(`${base}/ocr/zones/detect`, { method: "POST", body: form });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.width, 1600);
    assert.ok(body.zones.length >= 2, `zones: ${JSON.stringify(body.zones)}`);
  });

  it("POST /ocr with zones=auto OCRs each detected zone", { timeout: 300000 }, async () => {
    const png = await twoBlockPng();
    const { status, body } = await postOcr(png, "two-block.png", { zones: "auto" });
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.ok(Array.isArray(body.zones) && body.zones.length >= 2, `zones: ${JSON.stringify(body.zones)}`);
    assert.match(body.zones.map((z) => z.text).join("\n"), /invoice/i);
    assert.match(body.zones.map((z) => z.text).join("\n"), /total/i);
    assert.ok(body.text.includes("\n\n"), "assembled text should join zones with blank lines");
  });

  it("POST /ocr with inline zones OCRs the requested regions", { timeout: 300000 }, async () => {
    const png = await twoBlockPng();
    const zones = JSON.stringify([
      { name: "header", x: 0, y: 0, width: 1, height: 0.45 },
      { name: "footer", x: 0, y: 0.55, width: 1, height: 0.45 },
    ]);
    const { status, body } = await postOcr(png, "two-block.png", { zones });
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.strictEqual(body.zones.length, 2);
    assert.strictEqual(body.zones[0].name, "header");
    assert.match(body.zones[0].text, /invoice/i);
    assert.match(body.zones[1].text, /total/i);
  });

  it("zone sets CRUD over HTTP and OCR via zoneSet name", { timeout: 300000 }, async () => {
    const createRes = await fetch(`${base}/api/v1/ocr/zone-sets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "halves",
        zones: [
          { name: "top", x: 0, y: 0, width: 1, height: 0.45 },
          { name: "bottom", x: 0, y: 0.55, width: 1, height: 0.45 },
        ],
      }),
    });
    assert.strictEqual(createRes.status, 201);
    const created = (await createRes.json()).zoneSet;
    assert.ok(created.id);

    const dupRes = await fetch(`${base}/api/v1/ocr/zone-sets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "halves", zones: [{ x: 0, y: 0, width: 1, height: 0.2 }] }),
    });
    assert.strictEqual(dupRes.status, 400);

    const listRes = await fetch(`${base}/api/v1/ocr/zone-sets`);
    assert.strictEqual(listRes.status, 200);
    const list = (await listRes.json()).zoneSets;
    assert.ok(list.some((s) => s.id === created.id));

    const png = await twoBlockPng();
    const { status, body } = await postOcr(png, "two-block.png", { zoneSet: "halves" });
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.strictEqual(body.zones.length, 2);
    assert.match(body.zones[1].text, /total/i);

    const putRes = await fetch(`${base}/api/v1/ocr/zone-sets/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "two halves" }),
    });
    assert.strictEqual(putRes.status, 200);
    assert.strictEqual((await putRes.json()).zoneSet.description, "two halves");

    const delRes = await fetch(`${base}/api/v1/ocr/zone-sets/${created.id}`, { method: "DELETE" });
    assert.strictEqual(delRes.status, 204);
    const goneRes = await fetch(`${base}/api/v1/ocr/zone-sets/${created.id}`);
    assert.strictEqual(goneRes.status, 404);
  });

  it("POST /ocr deskew preprocessing reports steps and still reads text", { timeout: 300000 }, async () => {
    const upright = await makeTextPng(
      [
        { x: 80, y: 180, text: "Deskew Probe Line One" },
        { x: 80, y: 340, text: "Second Line Follows" },
      ],
      { width: 1600, height: 500, fontSize: 110 }
    );
    const skewed = await sharp(upright).rotate(5, { background: "#ffffff" }).png().toBuffer();
    const { status, body } = await postOcr(skewed, "skewed.png", { preprocess: JSON.stringify({ deskew: true }) });
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.match(body.text, /deskew/i);
    assert.ok(body.preprocessing, "response should carry preprocessing info");
    assert.ok(body.preprocessing.steps.some((s) => s.startsWith("deskew")), `steps: ${body.preprocessing.steps}`);
  });

  it("POST /ocr postprocess extractEntities returns structured fields", { timeout: 300000 }, async () => {
    const png = await makeTextPng([{ x: 60, y: 180, text: "Mail billing@example.com Total 42.50 EUR" }], {
      width: 2000,
      height: 400,
      fontSize: 90,
    });
    const { status, body } = await postOcr(png, "entities.png", {
      postprocess: JSON.stringify({ extractEntities: true, collapseWhitespace: true }),
    });
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.ok(body.entities, "entities missing");
    assert.ok(body.entities.emails.some((e) => e.includes("@example.com")), `emails: ${body.entities.emails}`);
    assert.ok(body.entities.amounts.some((a) => a.includes("42.50")), `amounts: ${body.entities.amounts}`);
  });

  it("POST /ocr rejects zones on PDF uploads and malformed JSON fields", async () => {
    // Minimal valid PDF (same hand-built pattern as ocr-pipeline tests).
    const content = "BT /F1 24 Tf 72 720 Td (Hello) Tj ET\n";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ];
    let out = "%PDF-1.4\n" + "\n".repeat(1200);
    const offsets = [];
    objs.forEach((b, i) => {
      offsets[i + 1] = Buffer.byteLength(out, "latin1");
      out += `${i + 1} 0 obj\n${b}\nendobj\n`;
    });
    const xrefPos = Buffer.byteLength(out, "latin1");
    let xref = "xref\n0 6\n0000000000 65535 f \n";
    for (let i = 1; i <= 5; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    out += xref + `\ntrailer\n<<\n/Size 6\n/Root 1 0 R\n>>\n\nstartxref\n${xrefPos}\n%%EOF`;
    const pdf = Buffer.from(out, "latin1");

    const zoned = await postOcr(pdf, "doc.pdf", { zones: "auto" });
    assert.strictEqual(zoned.status, 400);
    assert.match(zoned.body.error, /raster image/);

    const png = await twoBlockPng();
    const badZones = await postOcr(png, "two-block.png", { zones: "{not json" });
    assert.strictEqual(badZones.status, 400);
    const badPre = await postOcr(png, "two-block.png", { preprocess: "{nope" });
    assert.strictEqual(badPre.status, 400);
  });
});
