/**
 * PaddleOCR form-template tests.
 *
 * Unit: buildFormTemplate() proposes fields from detection boxes
 * (same-line and label-above-value pairs, leftover lines), slugify,
 * extractFields() containment, and the form-template registry.
 * HTTP: /api/v1/paddle/status, form-template CRUD, /ocr/form-extract.
 * The PaddleOCR detect endpoint asserts the 200 proposal shape when
 * paddleocr is installed, otherwise the documented 503 (CI has no
 * paddleocr — graceful degradation is the contract).
 */
process.env.API_KEYS = process.env.API_KEYS || "paddle-test-key";
process.env.RBAC_ASSIGNMENTS = process.env.RBAC_ASSIGNMENTS || "paddle-test-key=admin";
process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "1000";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { app, getScheduler } = require("../app");
const paddle = require("../src/modules/ocr-processing/paddle");
const formTemplates = require("../src/modules/ocr-processing/form-templates");

const PAGE = { width: 1600, height: 1000 };

function det(text, x, y, width, height, confidence = 0.98) {
  return { text, confidence, box: { x, y, width, height } };
}

describe("buildFormTemplate (unit)", () => {
  it("pairs a same-line label with its value", () => {
    const { fields } = paddle.buildFormTemplate(
      [det("Name:", 100, 100, 200, 40), det("John Smith", 340, 100, 380, 40)],
      PAGE
    );
    const f = fields.find((x) => x.name === "name");
    assert.ok(f, `fields: ${JSON.stringify(fields)}`);
    assert.strictEqual(f.sampleValue, "John Smith");
    assert.ok(Math.abs(f.box.x - 340 / 1600) < 0.01, `box.x=${f.box.x}`);
    assert.ok(f.box.width > 380 / 1600 - 0.02, `box.width=${f.box.width}`);
  });

  it("pairs a label with the value on the next line", () => {
    const { fields } = paddle.buildFormTemplate(
      [det("Total Amount:", 100, 100, 320, 40), det("42.50", 100, 180, 180, 40)],
      PAGE
    );
    const f = fields.find((x) => x.name === "total_amount");
    assert.ok(f, `fields: ${JSON.stringify(fields)}`);
    assert.strictEqual(f.sampleValue, "42.50");
  });

  it("turns leftover lines into unnamed fields and slugs Arabic labels", () => {
    const { fields } = paddle.buildFormTemplate(
      [
        det("المبلغ الإجمالي:", 900, 100, 300, 40),
        det("٩٩٩", 1240, 100, 120, 40),
        det("Some free standing heading", 100, 400, 700, 40),
      ],
      PAGE
    );
    const ar = fields.find((f) => /مبلغ/.test(f.name));
    assert.ok(ar, `fields: ${JSON.stringify(fields.map((f) => f.name))}`);
    assert.strictEqual(ar.sampleValue, "٩٩٩");
    const loose = fields.find((f) => f.label.includes("free standing"));
    assert.ok(loose, `fields: ${JSON.stringify(fields)}`);
    assert.strictEqual(loose.name, "some_free_standing_heading");
  });

  it("splits merged 'Label: value' line detections (real PaddleOCR output shape)", () => {
    const { fields } = paddle.buildFormTemplate(
      [
        det("Name: John Smith", 0, 78, 837, 100),
        det("Total:", 0, 283, 236, 101),
        det("42.50", 338, 289, 264, 95),
      ],
      PAGE
    );
    const name = fields.find((x) => x.name === "name");
    assert.ok(name, `fields: ${JSON.stringify(fields)}`);
    assert.strictEqual(name.sampleValue, "John Smith");
    const total = fields.find((x) => x.name === "total");
    assert.ok(total, `fields: ${JSON.stringify(fields)}`);
    assert.strictEqual(total.sampleValue, "42.50");
  });

  it("dedupes field names", () => {
    const { fields } = paddle.buildFormTemplate(
      [
        det("Date:", 100, 100, 150, 40), det("01/01/2026", 300, 100, 300, 40),
        det("Date:", 100, 200, 150, 40), det("02/01/2026", 300, 200, 300, 40),
      ],
      PAGE
    );
    const names = fields.map((f) => f.name);
    assert.strictEqual(new Set(names).size, names.length, `names: ${names}`);
  });
});

describe("extractFields (unit)", () => {
  it("assigns words by box containment in reading order", () => {
    const template = {
      fields: [
        { name: "name", box: { x: 0, y: 0, width: 0.5, height: 0.2 } },
        { name: "total", box: { x: 0.5, y: 0, width: 0.5, height: 0.2 } },
      ],
    };
    const words = [
      { text: "Smith", confidence: 90, bbox: { x0: 220, y0: 110, x1: 300, y1: 140 } },
      { text: "John", confidence: 95, bbox: { x0: 110, y0: 110, x1: 200, y1: 140 } },
      { text: "Outside", confidence: 99, bbox: { x0: 110, y0: 500, x1: 300, y1: 540 } },
      { text: "42.50", confidence: 88, bbox: { x0: 900, y0: 110, x1: 1000, y1: 140 } },
    ];
    const { values, fields } = paddle.extractFields(template, words, PAGE);
    assert.strictEqual(values.name, "John Smith");
    assert.strictEqual(values.total, "42.50");
    assert.strictEqual(fields[0].found, true);
    assert.strictEqual(fields[0].words, 2);
  });
});

describe("form-template registry (unit)", () => {
  beforeEach(() => formTemplates.clearFormTemplates());

  it("creates, lists, updates and deletes templates", () => {
    const t = formTemplates.createFormTemplate({
      name: "Invoice",
      fields: [{ name: "total", label: "Total:", box: { x: 0.1, y: 0.8, width: 0.4, height: 0.1 } }],
    });
    assert.match(t.id, /^ft_\d+$/);
    assert.strictEqual(formTemplates.getFormTemplate("invoice").id, t.id);
    const updated = formTemplates.updateFormTemplate(t.id, { description: "v2" });
    assert.strictEqual(updated.description, "v2");
    assert.strictEqual(formTemplates.deleteFormTemplate(t.id), true);
    assert.strictEqual(formTemplates.getFormTemplate(t.id), null);
  });

  it("rejects duplicates and out-of-range boxes", () => {
    const fields = [{ name: "a", box: { x: 0, y: 0, width: 0.5, height: 0.5 } }];
    formTemplates.createFormTemplate({ name: "One", fields });
    assert.throws(() => formTemplates.createFormTemplate({ name: "one", fields }), /already exists/);
    assert.throws(
      () => formTemplates.createFormTemplate({ name: "Two", fields: [{ name: "b", box: { x: 0.8, y: 0, width: 0.5, height: 0.5 } }] }),
      /extends beyond/
    );
  });

  it("templateToZones converts fields to OCR zones", () => {
    const zones = paddle.templateToZones({ fields: [{ name: "total", box: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 } }] });
    assert.deepStrictEqual(zones, [{ name: "total", page: 1, x: 0.1, y: 0.2, width: 0.3, height: 0.1 }]);
  });
});

async function makeFormPng() {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="100" y="220" font-family="Arial, sans-serif" font-size="110" fill="black">Hello DocuCore Form</text>` +
    `</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("form templates (real HTTP)", () => {
  let server;
  let base;
  let created;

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

  it("GET /api/v1/paddle/status reports availability shape", async () => {
    const { status, body } = await json("/api/v1/paddle/status?refresh=true");
    assert.strictEqual(status, 200);
    assert.strictEqual(typeof body.available, "boolean");
    assert.ok(body.python, `body: ${JSON.stringify(body)}`);
  });

  it("form-template CRUD lifecycle", async () => {
    const create = await json("/api/v1/form-templates", {
      method: "POST",
      body: {
        name: "HTTP Invoice",
        fields: [{ name: "headline", label: "Headline", box: { x: 0, y: 0.05, width: 1, height: 0.3 } }],
      },
    });
    assert.strictEqual(create.status, 201, JSON.stringify(create.body));
    created = create.body.template;
    assert.match(created.id, /^ft_\d+$/);

    const dup = await json("/api/v1/form-templates", {
      method: "POST",
      body: { name: "http invoice", fields: created.fields },
    });
    assert.strictEqual(dup.status, 400);
    assert.match(dup.body.error, /already exists/);

    const list = await json("/api/v1/form-templates");
    assert.strictEqual(list.status, 200);
    assert.ok(list.body.templates.some((t) => t.id === created.id));

    const put = await json(`/api/v1/form-templates/${created.id}`, { method: "PUT", body: { description: "updated" } });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.template.description, "updated");

    const missing = await json("/api/v1/form-templates/ft_999999");
    assert.strictEqual(missing.status, 404);
  });

  it("creates a template from a PaddleOCR-style proposal", async () => {
    const proposal = paddle.buildFormTemplate(
      [det("Name:", 100, 100, 200, 40), det("John Smith", 340, 100, 380, 40)],
      PAGE
    );
    const { status, body } = await json("/api/v1/form-templates", {
      method: "POST",
      body: { name: "Proposal Template", proposal },
    });
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.template.source.engine, "paddleocr");
    assert.strictEqual(body.template.fields[0].name, "name");
    assert.strictEqual(body.template.fields[0].label, "Name");
  });

  it("POST /ocr/form-extract reads values through a saved template", { timeout: 300000 }, async () => {
    const png = await makeFormPng();
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "form.png");
    form.append("templateId", created.id);
    form.append("lang", "eng");
    const res = await fetch(`${base}/ocr/form-extract`, { method: "POST", body: form });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.match(body.values.headline, /Hello DocuCore/);
    assert.strictEqual(body.fields[0].name, "headline");
  });

  it("POST /ocr/form-extract 404s an unknown template", async () => {
    const png = await makeFormPng();
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "form.png");
    form.append("templateId", "no-such-template");
    const res = await fetch(`${base}/ocr/form-extract`, { method: "POST", body: form });
    assert.strictEqual(res.status, 404);
  });

  it("POST /api/v1/form-templates/detect returns a proposal or a clear 503", { timeout: 600000 }, async () => {
    const png = await makeFormPng();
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
    assert.ok(Array.isArray(body.proposal.fields) && body.proposal.fields.length >= 1, JSON.stringify(body));
    assert.strictEqual(body.proposal.source.engine, "paddleocr");
  });

  it("DELETE removes the template", async () => {
    const del = await json(`/api/v1/form-templates/${created.id}`, { method: "DELETE" });
    assert.strictEqual(del.status, 204);
    const gone = await json(`/api/v1/form-templates/${created.id}`);
    assert.strictEqual(gone.status, 404);
  });
});

describe("Zone Templates screen exposes the PaddleOCR form panel (static)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "ui", "js", "screens", "zone-templates.js"), "utf8");

  it("wires detect/save/list/extract to the form-template endpoints", () => {
    assert.match(src, /\/api\/v1\/form-templates\/detect/);
    assert.match(src, /\/api\/v1\/form-templates/);
    assert.match(src, /\/ocr\/form-extract/);
    assert.match(src, /\/api\/v1\/paddle\/status/);
    for (const id of ["ftDetectBtn", "ftList", "ftProposal", "ftExtractBtn", "ftResults"]) {
      assert.ok(src.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.doesNotMatch(src, /onclick\s*=/);
  });
});
