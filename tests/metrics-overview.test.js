/**
 * Overview dashboard wiring: version/mode alignment, processing
 * metrics, engine/worker health, and document registration from
 * real OCR submissions (so /api/v1/documents stats + Recent
 * Activity reflect usage instead of permanent zeros).
 */
process.env.API_KEYS = process.env.API_KEYS || "metrics-test-key";
process.env.RBAC_ASSIGNMENTS = process.env.RBAC_ASSIGNMENTS || "metrics-test-key=admin";
process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "1000";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { app, getScheduler } = require("../app");
const { createOcrMetrics } = require("../src/modules/ocr-processing/metrics");

describe("createOcrMetrics (unit)", () => {
  it("tracks counts, averages and confidence (null excluded)", async () => {
    const m = createOcrMetrics();
    const t1 = m.begin();
    assert.strictEqual(m.snapshot().inFlight, 1);
    await new Promise((r) => setTimeout(r, 5));
    m.success(t1, 90);
    const t2 = m.begin();
    m.success(t2, null); // PDF-style job: completes, no confidence sample
    const t3 = m.begin();
    m.failure(t3, new Error("boom"));

    const s = m.snapshot();
    assert.strictEqual(s.started, 3);
    assert.strictEqual(s.completed, 2);
    assert.strictEqual(s.failed, 1);
    assert.strictEqual(s.inFlight, 0);
    assert.strictEqual(s.meanConfidence, 90);
    assert.ok(s.avgDurationMs >= 0 && s.avgDurationMs < 1000, `avg=${s.avgDurationMs}`);
    assert.strictEqual(typeof s.throughputPerMinute, "number");
    assert.strictEqual(s.lastError, "boom");
  });
});

async function makeSmokePng() {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="520">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="80" y="220" font-family="Arial, sans-serif" font-size="110" fill="black">Hello DocuCore Metrics</text>` +
    `</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("overview wiring (real HTTP)", () => {
  let server;
  let base;
  const adminHeaders = { "x-api-key": "metrics-test-key" };

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { await getScheduler().terminate(); } catch { /* no worker created */ }
  });

  const getJson = async (p, headers) => {
    const res = await fetch(`${base}${p}`, { headers });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  it("GET /api reports version v1 + default mode and lists new endpoints", async () => {
    const { status, body } = await getJson("/api");
    assert.strictEqual(status, 200);
    assert.strictEqual(body.version, "v1");
    assert.strictEqual(body.mode, "default");
    assert.ok(body.endpoints.includes("/api/v1/metrics"));
    assert.ok(body.endpoints.includes("/api/v1/engines/health"));
  });

  it("GET /api/v1/metrics starts at zero completions", async () => {
    const { status, body } = await getJson("/api/v1/metrics");
    assert.strictEqual(status, 200);
    assert.strictEqual(body.completed, 0);
    assert.strictEqual(body.failed, 0);
    assert.strictEqual(body.inFlight, 0);
    assert.strictEqual(body.meanConfidence, null);
  });

  it("GET /api/v1/engines/health reports tesseract + paddle state", async () => {
    const { status, body } = await getJson("/api/v1/engines/health");
    assert.strictEqual(status, 200);
    assert.ok(Array.isArray(body.tesseract.workers));
    assert.ok(Array.isArray(body.tesseract.loadedLanguages));
    assert.strictEqual(typeof body.paddleocr.available, "boolean");
  });

  it("smoke OCR increments metrics and registers a document", { timeout: 300000 }, async () => {
    const png = await makeSmokePng();
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "metrics-smoke.png");
    form.append("lang", "eng");
    const res = await fetch(`${base}/ocr`, { method: "POST", body: form });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.match(body.text, /Hello DocuCore/);

    const metrics = await getJson("/api/v1/metrics");
    assert.ok(metrics.body.completed >= 1, JSON.stringify(metrics.body));
    assert.ok(metrics.body.meanConfidence > 0, JSON.stringify(metrics.body));
    assert.ok(metrics.body.avgDurationMs > 0, JSON.stringify(metrics.body));

    const docs = await getJson("/api/v1/documents?size=5", adminHeaders);
    assert.strictEqual(docs.status, 200, JSON.stringify(docs.body));
    assert.ok(
      docs.body.items.some((d) => d.title === "metrics-smoke.png"),
      `items: ${JSON.stringify(docs.body.items)}`
    );

    const stats = await getJson("/api/v1/documents/stats", adminHeaders);
    assert.strictEqual(stats.status, 200);
    assert.ok(stats.body.totalDocuments >= 1, JSON.stringify(stats.body));

    const health = await getJson("/api/v1/engines/health");
    assert.deepStrictEqual(health.body.tesseract.loadedLanguages, ["eng"]);
    assert.strictEqual(health.body.tesseract.workers[0].state, "idle");
  });
});

describe("Overview screen consumes the live endpoints (static)", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  it("overview.js fetches metrics + engine health and renders real rows", () => {
    const src = read("public/ui/js/screens/overview.js");
    assert.match(src, /\/api\/v1\/metrics/);
    assert.match(src, /\/api\/v1\/engines\/health/);
    assert.match(src, /Mean OCR confidence/);
    assert.match(src, /Average processing time/);
    assert.match(src, /Tesseract workers/);
    assert.match(src, /PaddleOCR/);
  });

  it("analytics.js no longer claims the backend exposes no metrics", () => {
    const src = read("public/ui/js/screens/analytics.js");
    assert.doesNotMatch(src, /exposes no such metrics/);
    assert.match(src, /\/api\/v1\/metrics/);
  });
});
