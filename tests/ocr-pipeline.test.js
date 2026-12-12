/**
 * OCR pipeline regression tests — real HTTP requests against the default
 * entry point with real image/PDF payloads.
 *
 * Regression history (both defects shipped undetected because no test
 * performed a real POST /ocr request):
 *  1. getScheduler()/runOcr never registered a Tesseract worker with the
 *     scheduler and used the pre-v5 addJob(lang, fn) signature, so every
 *     image OCR request failed HTTP 500.
 *  2. extractPdfText read `.text` from the Promise returned by pdf-parse
 *     (v1 is async), so PDF uploads returned HTTP 200 with empty text.
 *
 * Image OCR needs Tesseract.js language data (downloaded/cached by
 * tesseract.js on first use), hence the generous timeouts.
 */
process.env.API_KEYS = process.env.API_KEYS || "ocr-pipeline-test-key";
process.env.RBAC_ASSIGNMENTS = process.env.RBAC_ASSIGNMENTS || "ocr-pipeline-test-key=admin";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { app, getScheduler } = require("../app");

let server;
let base;

// Hand-built minimal PDF with a classic xref table, byte-identical on
// every platform. The previous pdf-lib-generated fixture passed locally
// but Linux CI failed with pdf.js "bad XRef entry" (HTTP 500): fs-read
// pooled Buffers with byteOffset !== 0 are misread by the bundled
// pdf.js, so the server now copies to a fresh Uint8Array before
// parsing. Padding is blank lines after the header (above
// MIN_FILE_SIZE): long comment lines inside the file trip pdf.js lexer
// token limits on some parse paths.
function makeTextPdf(text, { corruptXref = false } = {}) {
  const esc = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content = `BT /F1 24 Tf 72 720 Td (${esc}) Tj ET\n`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n" + "\n".repeat(1200);
  const offsets = [];
  objs.forEach((body, i) => {
    offsets[i + 1] = Buffer.byteLength(out, "latin1");
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out, "latin1");
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (let i = 1; i <= 5; i++) {
    const off = corruptXref ? "0000000000" : String(offsets[i]).padStart(10, "0");
    xref += `${off} 00000 n \n`;
  }
  out += xref + `\ntrailer\n<<\n/Size 6\n/Root 1 0 R\n>>\n\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(out, "latin1");
}

async function makeTextImagePng() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="60" y="230" font-family="Arial, sans-serif" font-size="120" fill="black">Hello DocuCore</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Encode a PNG buffer as a 24-bit BMP (bottom-up BGR rows padded to 4 bytes).
async function makeBmpFromPng(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const rowSize = Math.floor((24 * width + 31) / 32) * 4;
  const pixelSize = rowSize * height;
  const fileSize = 54 + pixelSize;
  const buf = Buffer.alloc(fileSize);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelSize, 34);
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * channels;
    const dstRow = 54 + y * rowSize;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * channels;
      const d = dstRow + x * 3;
      buf[d] = data[s + 2];
      buf[d + 1] = data[s + 1];
      buf[d + 2] = data[s];
    }
  }
  return buf;
}

async function postOcr(buffer, filename, contentType, lang) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: contentType }), filename);
  form.append("lang", lang);
  const res = await fetch(`${base}/ocr`, { method: "POST", body: form });
  return { status: res.status, body: await res.json() };
}

describe("OCR pipeline (real requests)", () => {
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
      // No worker was ever created (e.g. every test skipped) — nothing to stop.
    }
  });

  it("POST /ocr extracts text from a text-bearing PDF", async () => {
    const pdf = await makeTextPdf("Hello DocuCore PDF");
    assert.ok(pdf.length >= 1024, "fixture must pass MIN_FILE_SIZE");
    const { status, body } = await postOcr(pdf, "fixture.pdf", "application/pdf", "eng");
    assert.strictEqual(status, 200);
    assert.strictEqual(typeof body.text, "string");
    assert.ok(
      body.text.includes("Hello DocuCore PDF"),
      `expected extracted PDF text, got ${JSON.stringify(body.text)}`
    );
  });

  it("POST /ocr extracts text from a PDF with a corrupted xref table", async () => {
    const pdf = await makeTextPdf("Hello DocuCore PDF", { corruptXref: true });
    const { status, body } = await postOcr(pdf, "corrupt-xref.pdf", "application/pdf", "eng");
    assert.strictEqual(status, 200);
    assert.ok(
      body.text.includes("Hello DocuCore PDF"),
      `expected text after xref repair, got ${JSON.stringify(body.text)}`
    );
  });

  it("POST /ocr OCRs a real image for eng, ara and fra", { timeout: 600000 }, async () => {
    const png = await makeTextImagePng();
    assert.ok(png.length >= 1024, "fixture must pass MIN_FILE_SIZE");
    for (const lang of ["eng", "ara", "fra"]) {
      const { status, body } = await postOcr(png, "fixture.png", "image/png", lang);
      assert.strictEqual(status, 200, `${lang}: expected 200, got ${status} (${body.error || ""})`);
      assert.strictEqual(typeof body.text, "string", `${lang}: text must be a string`);
      assert.strictEqual(typeof body.confidence, "number", `${lang}: confidence must be a number`);
      assert.strictEqual(body.language, lang);
      if (lang === "eng") {
        assert.match(body.text, /hello/i, `eng: expected to recognize rendered text, got ${JSON.stringify(body.text)}`);
      }
    }
  });

  it("decodeBmpToPng transcodes a 24-bit BMP to PNG", async () => {
    const { isBmp, decodeBmpToPng } = require("../src/modules/ocr-processing/bmp");
    const bmp = await makeBmpFromPng(await makeTextImagePng());
    assert.ok(isBmp(bmp));
    const png = await decodeBmpToPng(bmp);
    assert.strictEqual(png.subarray(0, 4).toString("hex"), "89504e47");
    const meta = await sharp(png).metadata();
    assert.strictEqual(meta.format, "png");
    await assert.rejects(decodeBmpToPng(Buffer.from("not a bmp")), /Not a BMP/);
  });

  // .bmp is an advertised upload format, but sharp cannot decode BMP:
  // uploads must be transcoded before the sharp pipeline (regression:
  // every BMP upload previously failed with HTTP 400).
  it("POST /ocr OCRs a BMP upload", { timeout: 300000 }, async () => {
    const bmp = await makeBmpFromPng(await makeTextImagePng());
    assert.ok(bmp.length >= 1024, "fixture must pass MIN_FILE_SIZE");
    const { status, body } = await postOcr(bmp, "fixture.bmp", "image/bmp", "eng");
    assert.strictEqual(status, 200, `expected 200, got ${status} (${body.error || ""})`);
    assert.match(body.text, /hello/i, `expected recognized text, got ${JSON.stringify(body.text)}`);
  });

  it("POST /ocr accepts the image/x-ms-bmp MIME alias", { timeout: 300000 }, async () => {
    const bmp = await makeBmpFromPng(await makeTextImagePng());
    const { status, body } = await postOcr(bmp, "fixture.bmp", "image/x-ms-bmp", "eng");
    assert.strictEqual(status, 200, `expected 200, got ${status} (${body.error || ""})`);
    assert.match(body.text, /hello/i);
  });
});
