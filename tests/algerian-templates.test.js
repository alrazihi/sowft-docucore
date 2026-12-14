/**
 * Predefined Algerian templates tests.
 *
 * Unit: catalog completeness (config/algerian-templates.json),
 * anchor matcher (Arabic-only / French-only / bilingual / English,
 * accent-folded), format validations, normalisation enrichment,
 * registry read-only guards, seeding idempotence.
 * HTTP: seeded templates listed (form templates + zone sets),
 * POST /api/v1/form-templates/match, predefined update/delete -> 403,
 * form-extract validation + autoMatch.
 */
process.env.API_KEYS = process.env.API_KEYS || "algerian-test-key";
process.env.RBAC_ASSIGNMENTS = process.env.RBAC_ASSIGNMENTS || "algerian-test-key=admin";
process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "1000";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { app, getScheduler } = require("../app");
const algerian = require("../src/modules/ocr-processing/algerian-templates");
const formTemplates = require("../src/modules/ocr-processing/form-templates");
const zones = require("../src/modules/ocr-processing/zones");

const EXPECTED_KEYS = [
  "cnibe", "biometric_passport", "driving_licence", "birth_certificate",
  "family_record_book", "residence_certificate",
  "trade_register", "nif_card", "nis_certificate", "tax_clearance",
  "g50_declaration", "articles_of_association",
  "chifa_card", "cnas_certificate", "casnos_certificate",
  "cacozatph_certificate".replace("oz", "ob"), "payslip",
  "rib_statement", "commercial_invoice", "vehicle_registration", "vehicle_inspection",
];

describe("Algerian catalog (unit)", () => {
  it("contains all 21 expected templates", () => {
    assert.strictEqual(algerian.CATALOG.length, 21);
    assert.deepStrictEqual(algerian.CATALOG.map((t) => t.key).sort(), [...EXPECTED_KEYS].sort());
  });

  it("groups templates into identity/corporate/social/banking", () => {
    const counts = {};
    for (const t of algerian.CATALOG) counts[t.category] = (counts[t.category] || 0) + 1;
    assert.deepStrictEqual(counts, { identity: 6, corporate: 6, social: 5, banking: 4 });
  });

  it("every template is trilingual with compilable anchors and sane fields", () => {
    for (const t of algerian.CATALOG) {
      for (const loc of ["eng", "fra", "ara"]) {
        assert.ok(t.names[loc] && t.names[loc].trim(), `${t.key}.names.${loc} missing`);
        assert.ok(t.descriptions[loc] && t.descriptions[loc].trim(), `${t.key}.descriptions.${loc} missing`);
      }
      assert.ok(Array.isArray(t.anchors) && t.anchors.length >= 2, `${t.key} anchors`);
      for (const a of t.anchors) assert.doesNotThrow(() => new RegExp(a, "iu"), `${t.key} anchor ${a}`);
      assert.ok(t.fields.length >= 5, `${t.key} fields`);
      const seen = new Set();
      for (const f of t.fields) {
        assert.ok(!seen.has(f.name), `${t.key} duplicate field ${f.name}`);
        seen.add(f.name);
        for (const loc of ["eng", "fra", "ara"]) assert.ok(f.labels[loc], `${t.key}.${f.name}.labels.${loc}`);
        assert.ok(f.box.x >= 0 && f.box.y >= 0 && f.box.x + f.box.width <= 1.0001 && f.box.y + f.box.height <= 1.0001, `${t.key}.${f.name} box in range`);
        if (f.validation) assert.ok(f.validation === "date_dz" || algerian.VALIDATION_PATTERNS[f.validation], `${t.key}.${f.name} known validation ${f.validation}`);
        if (f.normalize) assert.ok(["arabic", "french"].includes(f.normalize), `${t.key}.${f.name} normalize`);
      }
    }
  });

  it("carries the required Algerian format fields", () => {
    const byKey = Object.fromEntries(algerian.CATALOG.map((t) => [t.key, t]));
    const validations = (k) => byKey[k].fields.map((f) => f.validation).filter(Boolean);
    assert.ok(validations("cnibe").includes("nin"));
    assert.ok(validations("trade_register").includes("rc"));
    assert.ok(validations("trade_register").includes("nif"));
    assert.ok(validations("trade_register").includes("nis"));
    assert.ok(validations("rib_statement").includes("rib"));
    assert.ok(validations("vehicle_registration").includes("vin"));
    assert.ok(byKey.cnibe.fields.some((f) => f.normalize === "arabic"));
    assert.ok(byKey.g50_declaration.fields.some((f) => f.normalize === "french"));
  });
});

describe("anchor matcher (unit)", () => {
  it("matches Arabic-only headers", () => {
    const m = algerian.matchTemplates("بطاقة التعريف الوطنية البيومترية الإلكترونية\nالاسم الكامل");
    assert.strictEqual(m[0].key, "cnibe");
    assert.ok(m[0].score > 0);
  });

  it("matches French-only headers", () => {
    const m = algerian.matchTemplates("Acte de naissance — République Algérienne");
    assert.strictEqual(m[0].key, "birth_certificate");
  });

  it("matches bilingual AR-FR headers", () => {
    const m = algerian.matchTemplates("Passeport biométrique — جواز السفر البيومتري");
    assert.strictEqual(m[0].key, "biometric_passport");
  });

  it("matches English headers", () => {
    const m = algerian.matchTemplates("Commercial Invoice\nTotal TTC");
    assert.strictEqual(m[0].key, "commercial_invoice");
  });

  it("matches accent-stripped French OCR text via folding", () => {
    const m = algerian.matchTemplates("Carte d'identite nationale biometrique");
    assert.strictEqual(m[0].key, "cnibe");
  });

  it("ranks strongly-anchored templates first and returns [] for empty text", () => {
    const m = algerian.matchTemplates("Déclaration fiscale G50 — chiffre d'affaires");
    assert.strictEqual(m[0].key, "g50_declaration");
    assert.deepStrictEqual(algerian.matchTemplates(""), []);
    assert.deepStrictEqual(algerian.matchTemplates("unrelated shopping list"), []);
  });
});

describe("format validations (unit)", () => {
  const cases = [
    ["123456789012345678", "nin", true],
    ["12345678901234567", "nin", false],
    ["123456789012345", "nif", true],
    ["12345678901234567890", "nif", true],
    ["12345678901234", "nif", false],
    ["123456789012345", "nis", true],
    ["16A1234567", "rc", true],
    ["16C1234567", "rc", false],
    ["12345678901234567890", "rib", true],
    ["1234567890123456789", "rib", false],
    ["12/02/2024", "date_dz", true],
    ["2024-02-12", "date_dz", true],
    ["31/02/2024", "date_dz", false],
    ["32/01/2024", "date_dz", false],
    ["VF3LCBKF89S123456", "vin", true],
    ["12345-116-16", "plate", true],
  ];
  for (const [value, type, expected] of cases) {
    it(`validateValue(${value}, ${type}) === ${expected}`, () => {
      assert.strictEqual(algerian.validateValue(value, type), expected);
    });
  }

  it("returns null for empty values", () => {
    assert.strictEqual(algerian.validateValue("", "nin"), null);
    assert.strictEqual(algerian.validateValue("anything", null), null);
  });

  it("ignores separators in code values", () => {
    assert.strictEqual(algerian.validateValue("1234 5678 9012 3456 78", "nin"), true);
    assert.strictEqual(algerian.validateValue("16A-1234567", "rc"), true);
  });
});

describe("enrichment: validation + normalisation (unit)", () => {
  it("adds valid flags and normalises Arabic text fields, keeping rawValue", () => {
    const template = algerian.getCatalogTemplate("cnibe");
    const extracted = {
      values: { nin: "123456789012345678", full_name: "اللّغة", date_of_birth: "12/02/2024" },
      fields: [
        { name: "nin", value: "123456789012345678", confidence: 90, found: true },
        { name: "full_name", value: "اللّغة", confidence: 90, found: true },
        { name: "date_of_birth", value: "12/02/2024", confidence: 90, found: true },
      ],
    };
    const out = algerian.enrichExtracted(template, extracted);
    const nin = out.fields.find((f) => f.name === "nin");
    assert.strictEqual(nin.valid, true);
    const dob = out.fields.find((f) => f.name === "date_of_birth");
    assert.strictEqual(dob.valid, true);
    const name = out.fields.find((f) => f.name === "full_name");
    assert.strictEqual(name.rawValue, "اللّغة");
    assert.strictEqual(name.value, "اللغه");
    assert.strictEqual(name.valid, null);
    assert.strictEqual(out.values.full_name, "اللغه");
  });

  it("marks invalid codes as valid=false", () => {
    const template = algerian.getCatalogTemplate("trade_register");
    const out = algerian.enrichExtracted(template, {
      values: { rc_number: "99Z999" },
      fields: [{ name: "rc_number", value: "99Z999", confidence: 80, found: true }],
    });
    assert.strictEqual(out.fields[0].valid, false);
  });
});

describe("predefined read-only registries (unit)", () => {
  it("seeding is idempotent and honours SEED_PREDEFINED_TEMPLATES=false", () => {
    const again = algerian.seedPredefinedTemplates({ formTemplatesModule: formTemplates, zonesModule: zones });
    assert.strictEqual(again.formTemplates, 0);
    assert.strictEqual(again.zoneSets, 0);
    const prev = process.env.SEED_PREDEFINED_TEMPLATES;
    process.env.SEED_PREDEFINED_TEMPLATES = "false";
    try {
      const skipped = algerian.seedPredefinedTemplates({ formTemplatesModule: formTemplates, zonesModule: zones });
      assert.strictEqual(skipped.skipped, true);
    } finally {
      if (prev === undefined) delete process.env.SEED_PREDEFINED_TEMPLATES;
      else process.env.SEED_PREDEFINED_TEMPLATES = prev;
    }
  });

  it("users cannot create predefined templates through the public create path", () => {
    const t = formTemplates.createFormTemplate({
      name: "Sneaky Predefined",
      predefined: true,
      fields: [{ name: "a", box: { x: 0, y: 0, width: 0.5, height: 0.5 } }],
    });
    assert.strictEqual(t.predefined, false);
    assert.strictEqual(formTemplates.deleteFormTemplate(t.id), true);
  });

  it("predefined templates reject update and delete with HTTP 403 errors", () => {
    const seeded = formTemplates.getFormTemplate("cnibe") || formTemplates.listFormTemplates().find((t) => t.predefined);
    assert.ok(seeded, "a predefined template is seeded");
    assert.strictEqual(seeded.predefined, true);
    assert.throws(() => formTemplates.updateFormTemplate(seeded.id, { description: "x" }), (e) => e.status === 403);
    assert.throws(() => formTemplates.deleteFormTemplate(seeded.id), (e) => e.status === 403);
  });

  it("predefined zone sets reject update and delete with HTTP 403 errors", () => {
    const seeded = zones.listZoneSets().find((s) => s.predefined);
    assert.ok(seeded, "a predefined zone set is seeded");
    assert.throws(() => zones.updateZoneSet(seeded.id, { description: "x" }), (e) => e.status === 403);
    assert.throws(() => zones.deleteZoneSet(seeded.id), (e) => e.status === 403);
  });
});

async function makePng(text) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="100" y="220" font-family="Arial, sans-serif" font-size="110" fill="black">${text}</text>` +
    `</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("Algerian templates (real HTTP)", () => {
  let server;
  let base;
  let seededTemplate;
  let seededZoneSet;

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { await getScheduler().terminate(); } catch { /* no worker created */ }
  });

  const json = async (path, options = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: options.method || "GET",
      headers: { "Content-Type": "application/json" },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  it("lists 21 seeded predefined form templates with trilingual metadata", async () => {
    const { status, body } = await json("/api/v1/form-templates");
    assert.strictEqual(status, 200);
    const predefined = body.templates.filter((t) => t.predefined);
    assert.strictEqual(predefined.length, 21);
    seededTemplate = predefined.find((t) => t.key === "cnibe");
    assert.ok(seededTemplate, `keys: ${predefined.map((t) => t.key).join(",")}`);
    assert.ok(seededTemplate.names.ara && seededTemplate.names.fra);
    assert.ok(seededTemplate.anchors.length >= 2);
    const nin = seededTemplate.fields.find((f) => f.name === "nin");
    assert.strictEqual(nin.validation, "nin");
    assert.ok(nin.labels.ara && nin.labels.fra);
  });

  it("lists 21 seeded predefined zone sets", async () => {
    const { status, body } = await json("/api/v1/ocr/zone-sets");
    assert.strictEqual(status, 200);
    const predefined = body.zoneSets.filter((s) => s.predefined);
    assert.strictEqual(predefined.length, 21);
    seededZoneSet = predefined[0];
    assert.ok(seededZoneSet.zones.length >= 5);
  });

  it("POST /api/v1/form-templates/match ranks Arabic and French headers", async () => {
    const ar = await json("/api/v1/form-templates/match", {
      method: "POST",
      body: { text: "بطاقة التعريف الوطنية البيومترية الإلكترونية" },
    });
    assert.strictEqual(ar.status, 200, JSON.stringify(ar.body));
    assert.strictEqual(ar.body.matches[0].key, "cnibe");
    assert.ok(ar.body.matches[0].id, "seeded template id resolved");

    const fr = await json("/api/v1/form-templates/match", {
      method: "POST",
      body: { text: "Acte de naissance — extrait" },
    });
    assert.strictEqual(fr.status, 200);
    assert.strictEqual(fr.body.matches[0].key, "birth_certificate");
  });

  it("POST /api/v1/form-templates/match rejects empty text", async () => {
    const { status, body } = await json("/api/v1/form-templates/match", { method: "POST", body: { text: "  " } });
    assert.strictEqual(status, 400);
    assert.match(body.error, /text is required/);
  });

  it("predefined templates and zone sets are read-only over HTTP (403)", async () => {
    const putT = await json(`/api/v1/form-templates/${seededTemplate.id}`, { method: "PUT", body: { description: "hack" } });
    assert.strictEqual(putT.status, 403);
    const delT = await json(`/api/v1/form-templates/${seededTemplate.id}`, { method: "DELETE" });
    assert.strictEqual(delT.status, 403);

    const putZ = await json(`/api/v1/ocr/zone-sets/${seededZoneSet.id}`, { method: "PUT", body: { description: "hack" } });
    assert.strictEqual(putZ.status, 403);
    const delZ = await json(`/api/v1/ocr/zone-sets/${seededZoneSet.id}`, { method: "DELETE" });
    assert.strictEqual(delZ.status, 403);
  });

  it("POST /ocr/form-extract reports validation results for inline templates", { timeout: 300000 }, async () => {
    const png = await makePng("Hello DocuCore Form");
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "form.png");
    form.append("lang", "eng");
    form.append("templateJson", JSON.stringify({
      name: "nin-check",
      fields: [{ name: "nin", validation: "nin", box: { x: 0, y: 0, width: 1, height: 0.4 } }],
    }));
    const res = await fetch(`${base}/ocr/form-extract`, { method: "POST", body: form });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.strictEqual(body.fields[0].valid, false);
    assert.strictEqual(body.fields[0].validation, "nin");
  });

  it("POST /ocr/form-extract autoMatch picks the predefined template from OCR text", { timeout: 300000 }, async () => {
    const png = await makePng("Birth Certificate EC7");
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "birth.png");
    form.append("lang", "eng");
    form.append("autoMatch", "true");
    const res = await fetch(`${base}/ocr/form-extract`, { method: "POST", body: form });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(body.matchedTemplate, JSON.stringify(body));
    assert.strictEqual(body.template.predefined, true);
  });

  it("detect endpoint returns template suggestions when PaddleOCR is available (else clear 503)", { timeout: 600000 }, async () => {
    const png = await makePng("Birth Certificate");
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "form.png");
    form.append("lang", "eng");
    const res = await fetch(`${base}/api/v1/form-templates/detect`, { method: "POST", body: form });
    const body = await res.json();
    if (res.status === 503) {
      assert.match(body.error, /PaddleOCR/);
      return;
    }
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(Array.isArray(body.suggestions));
  });
});

describe("Zone Templates screen exposes predefined Algerian templates (static)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "ui", "js", "screens", "zone-templates.js"), "utf8");

  it("badges predefined templates, hides delete, and wires the match tester", () => {
    assert.match(src, /Predefined/);
    assert.match(src, /\/api\/v1\/form-templates\/match/);
    for (const id of ["ftMatchText", "ftMatchBtn", "ftMatchResults"]) {
      assert.ok(src.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.doesNotMatch(src, /onclick\s*=/);
  });
});
