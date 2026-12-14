/**
 * Cross-field validation + confidence routing (Bulk 3) — invoice
 * arithmetic (total ≈ net + tax), IBAN mod-97, Algerian RIB key,
 * date order, labelled EN/FR/AR text extraction, structured-field
 * aliases, and auto-accept vs review routing, wired into /ocr and
 * /ocr/form-extract responses and registration metadata.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-bulk3-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key,user-reader-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin,user-reader-key=reader";
process.env.RATE_LIMIT_MAX = "1000";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;
delete process.env.OCR_REVIEW_MIN_CONFIDENCE;
delete process.env.OCR_REVIEW_MIN_FIELD_CONFIDENCE;
delete process.env.AUTO_CREATE_REVIEW_TASKS;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const fv = require("../src/modules/ocr-processing/field-validation");
const { app, getScheduler } = require("../app");

const adminHeaders = { "x-api-key": "test-admin-key" };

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

const FR_INVOICE = [
  "Facture",
  "Date d'émission : 12/03/2026",
  "Date d'échéance : 12/04/2026",
  "Total HT : 1 000,00 DA",
  "TVA 19% : 190,00 DA",
  "TOTAL TTC : 1 190,00 DA",
  "IBAN : FR14 2004 1010 0505 0001 3M02 606",
].join("\n");

function ribWithKey(base18) {
  const key = String(97n - (BigInt(base18) % 97n)).padStart(2, "0");
  return base18 + key;
}

async function makeInvoicePng({ tvaLine = "TVA 19% 190,00 DA", ttcLine = "TOTAL TTC 1 190,00 DA" } = {}) {
  const lines = ["TOTAL HT 1 000,00 DA", tvaLine, ttcLine];
  const text = lines
    .map((l, i) => `<text x="60" y="${150 + i * 170}" font-family="Arial, sans-serif" font-size="84" fill="black">${l}</text>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1700" height="620"><rect width="100%" height="100%" fill="white"/>${text}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function postOcr(png, filename, extra = {}) {
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), filename);
  form.append("lang", extra.lang || "eng");
  for (const [k, v] of Object.entries(extra.fields || {})) form.append(k, v);
  const res = await fetch(base + "/ocr", { method: "POST", headers: adminHeaders, body: form });
  return { status: res.status, body: await res.json() };
}

describe("field-validation dates and identifiers (unit)", () => {
  it("parseAnyDate handles ISO, DD/MM/YYYY, DD.MM.YYYY and 2-digit years", () => {
    assert.strictEqual(fv.parseAnyDate("2026-03-12"), "2026-03-12");
    assert.strictEqual(fv.parseAnyDate("12/03/2026"), "2026-03-12");
    assert.strictEqual(fv.parseAnyDate("12.03.2026"), "2026-03-12");
    assert.strictEqual(fv.parseAnyDate("5/3/26"), "2026-03-05");
    assert.strictEqual(fv.parseAnyDate("31/02/2026"), null);
    assert.strictEqual(fv.parseAnyDate("not a date"), null);
    assert.strictEqual(fv.parseAnyDate(new Date(Date.UTC(2027, 0, 2))), "2027-01-02");
  });
  it("validateIban passes a real IBAN and fails a mutated checksum", () => {
    assert.strictEqual(fv.validateIban("FR1420041010050500013M02606").status, "pass");
    assert.strictEqual(fv.validateIban("FR14 2004 1010 0505 0001 3M02 606").status, "pass");
    const bad = fv.validateIban("FR1420041010050500013M02607");
    assert.strictEqual(bad.status, "fail");
    assert.strictEqual(bad.reason, "invalid-checksum");
    assert.strictEqual(fv.validateIban("FR14").status, "fail");
    assert.strictEqual(fv.validateIban("").status, "skip");
  });
  it("validateAlgerianRib passes the constructed key and warns on a wrong one", () => {
    const base18 = "001006000000000001"; // bank 001 + agency 006 + account 000000000001
    const good = ribWithKey(base18);
    assert.strictEqual(good.length, 20);
    const pass = fv.validateAlgerianRib(good);
    assert.strictEqual(pass.status, "pass");
    assert.strictEqual(pass.expectedKey, good.slice(18));
    const wrongKey = good.slice(18) === "00" ? "01" : "00";
    const warn = fv.validateAlgerianRib(base18 + wrongKey);
    assert.strictEqual(warn.status, "warn");
    assert.strictEqual(warn.expectedKey, good.slice(18));
    assert.strictEqual(fv.validateAlgerianRib("12345").status, "fail");
    assert.strictEqual(fv.validateAlgerianRib("").status, "skip");
  });
  it("validateDateOrder fails when due precedes issue", () => {
    assert.strictEqual(fv.validateDateOrder("12/03/2026", "12/04/2026").status, "pass");
    assert.strictEqual(fv.validateDateOrder("12/04/2026", "01/04/2026").status, "fail");
    assert.strictEqual(fv.validateDateOrder("12/03/2026", null).status, "skip");
  });
});

describe("labelled invoice extraction (unit)", () => {
  it("extracts FR amounts, dates with rate-aware TVA, and spaced IBAN", () => {
    const { fields } = fv.extractInvoiceFields(FR_INVOICE);
    assert.deepStrictEqual(
      { total: fields.total && fields.total.value, net: fields.net && fields.net.value, tax: fields.tax && fields.tax.value },
      { total: 1190, net: 1000, tax: 190 }
    );
    assert.strictEqual(fields.issueDate.value, "2026-03-12");
    assert.strictEqual(fields.dueDate.value, "2026-04-12");
    assert.strictEqual(fields.iban.value, "FR1420041010050500013M02606");
  });
  it("extracts EN subtotal/VAT/amount-due and ISO dates", () => {
    const text = [
      "Invoice INV-77",
      "Issue date: 2026-03-12",
      "Due date: 12/04/2026",
      "Subtotal: 1,234.56 USD",
      "VAT 19% : 234.56 USD",
      "Amount due: 1,469.12 USD",
    ].join("\n");
    const { fields } = fv.extractInvoiceFields(text);
    assert.strictEqual(fields.net.value, 1234.56);
    assert.strictEqual(fields.tax.value, 234.56);
    assert.strictEqual(fields.total.value, 1469.12);
    assert.strictEqual(fields.issueDate.value, "2026-03-12");
    assert.strictEqual(fields.dueDate.value, "2026-04-12");
  });
  it("extracts Arabic net/tax/total labels", () => {
    const text = ["المبلغ قبل الضريبة 1 000,00 DA", "ضريبة القيمة المضافة 190,00 DA", "المجموع 1 190,00 DA"].join("\n");
    const { fields } = fv.extractInvoiceFields(text);
    assert.strictEqual(fields.net.value, 1000);
    assert.strictEqual(fields.tax.value, 190);
    assert.strictEqual(fields.total.value, 1190);
  });
  it("classifyFieldKey maps structured aliases onto canonical keys", () => {
    assert.strictEqual(fv.classifyFieldKey("total_ttc"), "total");
    assert.strictEqual(fv.classifyFieldKey("montant_ht"), "net");
    assert.strictEqual(fv.classifyFieldKey("tva"), "tax");
    assert.strictEqual(fv.classifyFieldKey("issue_date"), "issueDate");
    assert.strictEqual(fv.classifyFieldKey("date_echeance"), "dueDate");
    assert.strictEqual(fv.classifyFieldKey("iban"), "iban");
    assert.strictEqual(fv.classifyFieldKey("rib"), "rib");
    assert.strictEqual(fv.classifyFieldKey("customer_name"), null);
  });
});

describe("validateExtractedDocument (unit)", () => {
  it("passes a consistent FR invoice and reports each check", () => {
    const v = fv.validateExtractedDocument({ text: FR_INVOICE });
    assert.strictEqual(v.valid, true);
    const byName = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    assert.strictEqual(byName["invoice-arithmetic"].status, "pass");
    assert.strictEqual(byName["invoice-arithmetic"].expected, 1190);
    assert.strictEqual(byName["date-order"].status, "pass");
    assert.strictEqual(byName["iban-checksum"].status, "pass");
    assert.strictEqual(byName["rib-key"].status, "skip");
    assert.strictEqual(v.fieldsUsed.total.value, 1190);
    assert.strictEqual(v.fieldsUsed.total.source, "text");
  });
  it("fails arithmetic on a wrong total, within default tolerance otherwise", () => {
    const bad = fv.validateExtractedDocument({ text: FR_INVOICE.replace("1 190,00", "9 999,99") });
    assert.strictEqual(bad.valid, false);
    const arith = bad.checks.find((c) => c.name === "invoice-arithmetic");
    assert.strictEqual(arith.status, "fail");
    assert.strictEqual(arith.expected, 1190);
    assert.strictEqual(arith.actual, 9999.99);

    const withinTolerance = fv.validateExtractedDocument({
      fields: { total: "1190.50", net: "1000.00", tax: "190.00" },
    });
    assert.strictEqual(withinTolerance.valid, true);
    assert.ok(withinTolerance.checks[0].tolerance >= 0.5);
  });
  it("fails date-order when the due date precedes the issue date in text", () => {
    const v = fv.validateExtractedDocument({
      text: FR_INVOICE.replace("12/04/2026", "01/03/2026"),
    });
    assert.strictEqual(v.valid, false);
    assert.strictEqual(v.checks.find((c) => c.name === "date-order").status, "fail");
  });
  it("accepts aliased structured fields (map and array forms); structured wins over text", () => {
    const fromMap = fv.validateExtractedDocument({ fields: { total_ttc: "1 190,00", ht: 1000, tva: "190,00" } });
    assert.strictEqual(fromMap.checks[0].status, "pass");
    assert.strictEqual(fromMap.fieldsUsed.total.source, "structured");

    const fromArray = fv.validateExtractedDocument({
      fields: [
        { name: "montant_total", value: "1 190,00" },
        { name: "total_ht", value: "1 000,00" },
        { name: "tva", value: "190,00" },
      ],
    });
    assert.strictEqual(fromArray.checks[0].status, "pass");

    const structuredWins = fv.validateExtractedDocument({
      text: FR_INVOICE.replace("1 190,00", "9 999,99"),
      fields: { total_ttc: "1 190,00", ht: 1000, tva: 190 },
    });
    assert.strictEqual(structuredWins.valid, true);
    assert.strictEqual(structuredWins.fieldsUsed.total.value, 1190);
  });
});

describe("routeByConfidence (unit)", () => {
  const validDoc = fv.validateExtractedDocument({ text: FR_INVOICE });
  const invalidDoc = fv.validateExtractedDocument({ text: FR_INVOICE.replace("1 190,00", "9 999,99") });

  it("auto-accepts a confident, valid document", () => {
    const r = fv.routeByConfidence({ confidence: 95, validation: validDoc });
    assert.strictEqual(r.route, "auto-accept");
    assert.strictEqual(r.requiredReview, false);
    assert.deepStrictEqual(r.reasons, []);
  });
  it("routes low document confidence to review", () => {
    const r = fv.routeByConfidence({ confidence: 40, validation: validDoc });
    assert.strictEqual(r.route, "review");
    assert.ok(r.reasons.some((x) => /document-confidence 40 below 70/.test(x)), JSON.stringify(r.reasons));
  });
  it("skips the document check when confidence is null (embedded-text PDFs)", () => {
    const r = fv.routeByConfidence({ confidence: null, validation: validDoc });
    assert.strictEqual(r.route, "auto-accept");
  });
  it("routes validation failures to review even at high confidence", () => {
    const r = fv.routeByConfidence({ confidence: 95, validation: invalidDoc });
    assert.strictEqual(r.route, "review");
    assert.ok(r.reasons.some((x) => /validation-failed: invoice-arithmetic/.test(x)), JSON.stringify(r.reasons));
  });
  it("routes low per-field confidence to review and honours per-field thresholds", () => {
    const low = fv.routeByConfidence({ confidence: 95, validation: validDoc, fieldConfidences: { total: 40 } });
    assert.strictEqual(low.route, "review");
    assert.ok(low.reasons.some((x) => /field 'total' confidence 40 below 75/.test(x)), JSON.stringify(low.reasons));

    const relaxed = fv.routeByConfidence({
      confidence: 95, validation: validDoc,
      fieldConfidences: { total: 40 }, fieldThresholds: { total: 30 },
    });
    assert.strictEqual(relaxed.route, "auto-accept");
  });
  it("honours OCR_REVIEW_MIN_CONFIDENCE / OCR_REVIEW_MIN_FIELD_CONFIDENCE env overrides", () => {
    process.env.OCR_REVIEW_MIN_CONFIDENCE = "30";
    try {
      const r = fv.routeByConfidence({ confidence: 40, validation: validDoc });
      assert.strictEqual(r.route, "auto-accept");
      assert.strictEqual(r.thresholds.minConfidence, 30);
    } finally {
      delete process.env.OCR_REVIEW_MIN_CONFIDENCE;
    }
  });
});

describe("HTTP /ocr validation + routing", () => {
  it("consistent invoice image: arithmetic passes, validation valid", { timeout: 300000 }, async () => {
    const png = await makeInvoicePng();
    const res = await postOcr(png, "invoice-ok.png");
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.validation, "validation present");
    const arith = res.body.validation.checks.find((c) => c.name === "invoice-arithmetic");
    assert.ok(arith, JSON.stringify(res.body.validation));
    assert.strictEqual(arith.status, "pass", JSON.stringify(res.body.validation));
    assert.strictEqual(res.body.validation.valid, true);
    assert.ok(res.body.routing && ["auto-accept", "review"].includes(res.body.routing.route));
    if (res.body.routing.route === "review") {
      assert.ok(!res.body.routing.reasons.some((x) => x.includes("validation-failed")), JSON.stringify(res.body.routing));
    }
  });

  it("inconsistent invoice image: arithmetic fails and routing sends it to review", { timeout: 300000 }, async () => {
    const png = await makeInvoicePng({ ttcLine: "TOTAL TTC 9 999,99 DA" });
    const res = await postOcr(png, "invoice-bad.png");
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const arith = res.body.validation.checks.find((c) => c.name === "invoice-arithmetic");
    assert.strictEqual(arith.status, "fail", JSON.stringify(res.body.validation));
    assert.strictEqual(res.body.validation.valid, false);
    assert.strictEqual(res.body.routing.route, "review");
    assert.ok(res.body.routing.reasons.some((x) => x.includes("validation-failed")), JSON.stringify(res.body.routing));
  });

  it("AUTO_CREATE_REVIEW_TASKS=true stamps a reviewTaskId on routed documents", { timeout: 300000 }, async () => {
    process.env.AUTO_CREATE_REVIEW_TASKS = "true";
    try {
      const png = await makeInvoicePng({ ttcLine: "TOTAL TTC 8 888,88 DA" });
      const res = await postOcr(png, "invoice-task.png");
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.routing.route, "review");
      assert.match(res.body.routing.reviewTaskId || "", /^task_/);
    } finally {
      delete process.env.AUTO_CREATE_REVIEW_TASKS;
    }
  });

  it("non-invoice image still carries validation with skipped checks", { timeout: 300000 }, async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400"><rect width="100%" height="100%" fill="white"/><text x="60" y="230" font-family="Arial, sans-serif" font-size="110" fill="black">Hello DocuCore</text></svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const res = await postOcr(png, "hello.png");
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.validation.checks.length, 4);
    assert.strictEqual(res.body.validation.valid, true);
    assert.strictEqual(res.body.validation.checks.find((c) => c.name === "invoice-arithmetic").status, "skip");
  });
});

describe("HTTP /ocr/form-extract validation + routing", () => {
  it("structured template fields drive the arithmetic check", { timeout: 300000 }, async () => {
    const create = await fetch(base + "/api/v1/form-templates", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders },
      body: JSON.stringify({
        name: "bulk3 invoice template",
        fields: [
          { name: "total_ht", label: "Total HT", box: { x: 0, y: 0, width: 1, height: 0.34 } },
          { name: "tva", label: "TVA", box: { x: 0, y: 0.34, width: 1, height: 0.33 } },
          { name: "total_ttc", label: "Total TTC", box: { x: 0, y: 0.67, width: 1, height: 0.33 } },
        ],
      }),
    });
    const created = await create.json();
    assert.strictEqual(create.status, 201, JSON.stringify(created));

    const png = await makeInvoicePng({ tvaLine: "TVA 190,00 DA" });
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "invoice-form.png");
    form.append("templateId", created.template.id);
    form.append("lang", "eng");
    const res = await fetch(base + "/ocr/form-extract", { method: "POST", headers: adminHeaders, body: form });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(body.validation, "validation present");
    const arith = body.validation.checks.find((c) => c.name === "invoice-arithmetic");
    assert.strictEqual(arith.status, "pass", JSON.stringify(body.validation));
    assert.strictEqual(body.validation.fieldsUsed.total.value, 1190);
    assert.strictEqual(body.validation.fieldsUsed.total.source, "structured");
    assert.ok(body.routing && ["auto-accept", "review"].includes(body.routing.route));
  });
});
