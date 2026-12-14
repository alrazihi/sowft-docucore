/**
 * Duplicate detection (Bulk 2) — file/text fingerprints plus
 * business-key (invoice ref / amount / date) scoring, wired into
 * document registration and every OCR registration path.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-duplicates-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key,user-reader-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin,user-reader-key=reader";
process.env.RATE_LIMIT_MAX = "1000";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const dup = require("../src/modules/document-repository/duplicates");
const { app, getScheduler } = require("../app");

const adminHeaders = { "x-api-key": "test-admin-key" };
const STAMP = `${process.pid}${Date.now() % 100000}`;
const REF = `INV-2026-${STAMP}`;

let server;
let base;
let docA;
let docB;
let docC;
let docD;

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

async function reqJson(method, pathname, body, headers = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

async function makeTextImagePng(word) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="60" y="230" font-family="Arial, sans-serif" font-size="110" fill="black">${word}</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("duplicates module (unit)", () => {
  it("normalises case, spacing and accents into one fingerprint", () => {
    assert.strictEqual(
      dup.normalizeTextForFingerprint("Héllo   WÖRLD — café!"),
      dup.normalizeTextForFingerprint("hello world cafe")
    );
    assert.strictEqual(
      dup.fingerprintText("Facture 123,56 DA"),
      dup.fingerprintText("FACTURE 123,56 DA")
    );
    assert.strictEqual(dup.fingerprintText(""), null);
    assert.strictEqual(dup.fingerprintText("   "), null);
  });
  it("extracts invoice refs, normalised amounts and dates", () => {
    const keys = dup.extractBusinessKeys(
      `Facture n° ${REF} du 12/03/2026 Total: 1 234,56 DA — paid 2026-03-12, ref. INV-2026-OTHER`
    );
    assert.ok(keys.invoiceRefs.includes(`INV2026${STAMP}`), `refs: ${keys.invoiceRefs}`);
    assert.ok(keys.invoiceRefs.includes("INV2026OTHER"));
    assert.ok(keys.amounts.includes("1234.56"), `amounts: ${keys.amounts}`);
    assert.ok(keys.dates.includes("2026-03-12"), `dates: ${keys.dates}`);
    assert.strictEqual(dup.normalizeAmount("1 234,56"), "1234.56");
    assert.strictEqual(dup.normalizeAmount("1,234.56"), "1234.56");
    assert.strictEqual(dup.normalizeAmount("12.345,00"), "12345.00");
    assert.strictEqual(dup.normalizeAmount("500 DA"), "500.00");
  });
  it("scores identical file/text and business-key matches, rejects weak ones", () => {
    const bytes = Buffer.from("same-bytes");
    const a = dup.buildFingerprint({ contentBuffer: bytes, text: `Facture ${REF} 100.00 EUR 12/03/2026` });
    const sameFile = dup.buildFingerprint({ contentBuffer: bytes, text: "totally different words" });
    assert.deepStrictEqual(dup.scoreFingerprint(a, sameFile), { score: 100, reasons: ["identical-file"] });

    const sameText = dup.buildFingerprint({ contentBuffer: Buffer.from("other"), text: `FACTURE ${REF} 100.00 EUR 12/03/2026` });
    assert.deepStrictEqual(dup.scoreFingerprint(a, sameText), { score: 95, reasons: ["identical-text"] });

    const sameRefAmount = dup.buildFingerprint({ text: `Invoice ${REF} total 100.00 USD dated 01/01/2027` });
    assert.deepStrictEqual(dup.scoreFingerprint(a, sameRefAmount), { score: 85, reasons: ["same-invoice-ref", "same-amount"] });

    const sameRefOnly = dup.buildFingerprint({ text: `Invoice ${REF} total 999.99 USD` });
    assert.deepStrictEqual(dup.scoreFingerprint(a, sameRefOnly), { score: 70, reasons: ["same-invoice-ref"] });

    const sameAmountDate = dup.buildFingerprint({ text: `Receipt 100.00 USD 12/03/2026` });
    assert.deepStrictEqual(dup.scoreFingerprint(a, sameAmountDate), { score: 55, reasons: ["same-amount", "same-date"] });

    const unrelated = dup.buildFingerprint({ text: "Medical certificate 10.00 EUR 01/01/2020" });
    assert.strictEqual(dup.scoreFingerprint(a, unrelated), null);
  });
  it("findDuplicates skips deleted docs and the excluded id", () => {
    const fp = dup.buildFingerprint({ text: `Facture ${REF} 100.00 EUR` });
    const docs = [
      { id: "self", title: "Self", status: "active", extractedText: `Facture ${REF} 100.00 EUR`, metadata: {} },
      { id: "gone", title: "Deleted", status: "deleted", extractedText: `Facture ${REF} 100.00 EUR`, metadata: {} },
      { id: "twin", title: "Twin", status: "active", extractedText: `Facture ${REF} 100.00 EUR`, metadata: {} },
    ];
    const found = dup.findDuplicates(fp, docs, { excludeId: "self" });
    assert.deepStrictEqual(found.map((f) => f.documentId), ["twin"]);
  });
});

describe("document registration duplicate warnings", () => {
  const invoiceText = `Facture n° ${REF} du 12/03/2026 Fournisseur Alger SARL Total TTC 1 234,56 DA`;
  const b64 = (s) => Buffer.from(s).toString("base64");

  it("first registration has no duplicates; identical file scores 100", async () => {
    const a = await reqJson("POST", "/api/v1/documents", {
      title: "Invoice Original", tenantId: "default", content: b64("file-A-bytes"), extractedText: invoiceText,
    }, adminHeaders);
    assert.strictEqual(a.status, 201);
    assert.deepStrictEqual(a.body.duplicates, []);
    docA = a.body.document;

    const b = await reqJson("POST", "/api/v1/documents", {
      title: "Invoice Copy", tenantId: "default", content: b64("file-A-bytes"), extractedText: "Completely different body text",
    }, adminHeaders);
    assert.strictEqual(b.status, 201);
    docB = b.body.document;
    const hit = b.body.duplicates.find((d) => d.documentId === docA.id);
    assert.ok(hit, `expected duplicate of A, got ${JSON.stringify(b.body.duplicates)}`);
    assert.strictEqual(hit.score, 100);
    assert.deepStrictEqual(hit.reasons, ["identical-file"]);
  });
  it("same normalised text scores 95; same ref+amount scores 85", async () => {
    const c = await reqJson("POST", "/api/v1/documents", {
      title: "Invoice Rescanned", tenantId: "default", content: b64("file-C-bytes"),
      extractedText: `FACTURE   N° ${REF} DU 12/03/2026 FOURNISSEUR ALGER SARL TOTAL TTC 1 234,56 DA`,
    }, adminHeaders);
    assert.strictEqual(c.status, 201);
    docC = c.body.document;
    const hit95 = c.body.duplicates.find((d) => d.documentId === docA.id);
    assert.ok(hit95 && hit95.score === 95, `expected identical-text 95 vs A, got ${JSON.stringify(c.body.duplicates)}`);

    const d = await reqJson("POST", "/api/v1/documents", {
      title: "Invoice Portal Copy", tenantId: "default", content: b64("file-D-bytes"),
      extractedText: `Invoice ${REF} dated 2026-04-01 Amount due 1234.56 EUR`,
    }, adminHeaders);
    assert.strictEqual(d.status, 201);
    docD = d.body.document;
    const hit85 = d.body.duplicates.find((x) => x.documentId === docA.id);
    assert.ok(hit85 && hit85.score === 85, `expected ref+amount 85 vs A, got ${JSON.stringify(d.body.duplicates)}`);
    assert.ok(hit85.reasons.includes("same-invoice-ref") && hit85.reasons.includes("same-amount"));
  });
  it("unrelated document reports no duplicates", async () => {
    const e = await reqJson("POST", "/api/v1/documents", {
      title: "Medical Certificate", tenantId: "default", content: b64("file-E-bytes"),
      extractedText: "Medical certificate patient John Smith date 01/01/2020 fee 10.00 EUR",
    }, adminHeaders);
    assert.strictEqual(e.status, 201);
    assert.deepStrictEqual(e.body.duplicates, []);
  });
  it("GET /documents/:id/duplicates lists matches sorted by score, excluding self", async () => {
    const res = await reqJson("GET", `/api/v1/documents/${docA.id}/duplicates`, undefined, adminHeaders);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.documentId, docA.id);
    const ids = res.body.duplicates.map((d) => d.documentId);
    assert.ok(ids.includes(docB.id) && ids.includes(docC.id) && ids.includes(docD.id), `ids: ${ids}`);
    assert.ok(!ids.includes(docA.id));
    const scores = res.body.duplicates.map((d) => d.score);
    assert.deepStrictEqual(scores, [...scores].sort((x, y) => y - x), "sorted desc");
    assert.strictEqual(res.body.duplicates[0].score, 100);

    const missing = await reqJson("GET", "/api/v1/documents/doc-nope/duplicates", undefined, adminHeaders);
    assert.strictEqual(missing.status, 404);
  });
  it("stored fingerprint is visible in document metadata", async () => {
    const res = await reqJson("GET", `/api/v1/documents/${docA.id}`, undefined, adminHeaders);
    assert.strictEqual(res.status, 200);
    const fp = res.body.document.metadata && res.body.document.metadata.fingerprint;
    assert.ok(fp && fp.fileSha256 && fp.textSha256, `metadata: ${JSON.stringify(res.body.document.metadata)}`);
    assert.ok(fp.businessKeys.invoiceRefs.includes(`INV2026${STAMP}`));
  });
});

describe("OCR upload duplicate warnings", () => {
  async function postOcr(png, filename) {
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), filename);
    form.append("lang", "eng");
    const res = await fetch(base + "/ocr", { method: "POST", body: form });
    return { status: res.status, body: await res.json() };
  }
  it("second identical upload warns with identical-file; a fresh upload does not", { timeout: 300000 }, async () => {
    const png = await makeTextImagePng(`DupZebra${STAMP}`);
    const first = await postOcr(png, "dup-first.png");
    assert.strictEqual(first.status, 200);
    assert.deepStrictEqual(first.body.duplicates, []);

    const second = await postOcr(png, "dup-second.png");
    assert.strictEqual(second.status, 200);
    assert.ok(Array.isArray(second.body.duplicates) && second.body.duplicates.length >= 1);
    assert.strictEqual(second.body.duplicates[0].score, 100);
    assert.ok(second.body.duplicates[0].reasons.includes("identical-file"));
    assert.ok(second.body.duplicates[0].documentId);
    assert.strictEqual(second.body.duplicates[0].title, "dup-first.png");

    const other = await postOcr(await makeTextImagePng(`FreshYak${STAMP}`), "fresh.png");
    assert.strictEqual(other.status, 200);
    assert.deepStrictEqual(other.body.duplicates, []);
  });
});
