/**
 * Enterprise features batch — Prometheus metrics + per-route usage,
 * production-secret validation, request IDs, health/version probes,
 * session inventory, OCR txt/tsv output + Idempotency-Key replay,
 * text language detection, document bulk-delete + checksum,
 * form-template / zone-set export-import, and the UI command
 * palette / keyboard shortcuts / system theme / PWA shell.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const tmpUsers = path.join(os.tmpdir(), `docucore-enterprise-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key,user-reader-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin,user-reader-key=reader";
process.env.RATE_LIMIT_MAX = "1000";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;
delete process.env.SEED_PREDEFINED_TEMPLATES;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { createOcrMetrics, createRequestUsage, normalizeRoutePath } = require("../src/modules/ocr-processing/metrics");
const { app, getScheduler, validateProductionSecrets } = require("../app");

const ROOT = path.join(__dirname, "..");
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

async function reqJson(method, pathname, body, headers = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text, headers: res.headers };
}

async function makeTextImagePng() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="60" y="230" font-family="Arial, sans-serif" font-size="120" fill="black">Hello DocuCore</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("validateProductionSecrets (unit)", () => {
  const good = { API_KEYS: "real-key-123", OAUTH_SECRET: "a-very-long-real-secret-value" };
  it("accepts a properly configured production env", () => {
    assert.deepStrictEqual(validateProductionSecrets(good), []);
  });
  it("flags missing API_KEYS and OAUTH_SECRET", () => {
    const problems = validateProductionSecrets({});
    assert.strictEqual(problems.length, 2);
    assert.match(problems[0], /API_KEYS is not set/);
    assert.match(problems[1], /OAUTH_SECRET is not set/);
  });
  it("flags placeholder values and a short secret", () => {
    const problems = validateProductionSecrets({ API_KEYS: "change-me-now", OAUTH_SECRET: "short" });
    assert.ok(problems.some((p) => /placeholder/.test(p) && /API_KEYS/.test(p)));
    assert.ok(problems.some((p) => /OAUTH_SECRET/.test(p)));
  });
  it("flags the loopback dev-key shim being enabled", () => {
    const problems = validateProductionSecrets({ ...good, UI_DEV_API_KEY: "dev" });
    assert.ok(problems.some((p) => /UI_DEV_API_KEY/.test(p)));
  });
});

describe("request usage + route normalisation (unit)", () => {
  it("collapses generated id segments to :id", () => {
    assert.strictEqual(normalizeRoutePath("/api/v1/form-templates/ft_12"), "/api/v1/form-templates/:id");
    assert.strictEqual(normalizeRoutePath("/api/v1/ocr/zone-sets/zs_3"), "/api/v1/ocr/zone-sets/:id");
    assert.strictEqual(normalizeRoutePath("/api/v1/documents/42"), "/api/v1/documents/:id");
    assert.strictEqual(normalizeRoutePath("/api/v1/documents/550e8400-e29b-41d4-a716-446655440000"), "/api/v1/documents/:id");
    assert.strictEqual(normalizeRoutePath("/health/live"), "/health/live");
    assert.strictEqual(normalizeRoutePath("/api/v1/documents?size=5"), "/api/v1/documents");
  });
  it("counts totals, per-route counts and error rate", () => {
    const usage = createRequestUsage();
    usage.observe("GET", "/health/live", 200);
    usage.observe("GET", "/health/live", 200);
    usage.observe("POST", "/ocr", 400);
    const snap = usage.snapshot();
    assert.strictEqual(snap.total, 3);
    assert.strictEqual(snap.errors, 1);
    assert.strictEqual(snap.errorRate, Math.round((1 / 3) * 10000) / 10000);
    const live = snap.routes.find((r) => r.route === "/health/live");
    assert.strictEqual(live.count, 2);
    assert.strictEqual(live.errors, 0);
  });
});

describe("Prometheus exposition (unit)", () => {
  it("renders counters and gauges after jobs run", () => {
    const m = createOcrMetrics();
    const t = m.begin();
    m.success(t, 90);
    const t2 = m.begin();
    m.failure(t2, new Error("boom"));
    const text = m.toPrometheus();
    assert.match(text, /sowft_ocr_jobs_started_total 2/);
    assert.match(text, /sowft_ocr_jobs_completed_total 1/);
    assert.match(text, /sowft_ocr_jobs_failed_total 1/);
    assert.match(text, /sowft_ocr_mean_confidence 90/);
    assert.match(text, /# TYPE sowft_ocr_jobs_in_flight gauge/);
  });
});

describe("health, version, metrics and usage endpoints", () => {
  it("GET /health/live and /health/ready report ok/ready", async () => {
    const live = await reqJson("GET", "/health/live");
    assert.strictEqual(live.status, 200);
    assert.strictEqual(live.body.status, "ok");
    const ready = await reqJson("GET", "/health/ready");
    assert.strictEqual(ready.status, 200);
    assert.strictEqual(ready.body.status, "ready");
    assert.ok(ready.body.checks.persistence);
  });
  it("GET /version reports build info", async () => {
    const res = await reqJson("GET", "/version");
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.version);
    assert.match(res.body.node, /^v\d+/);
    assert.ok("gitSha" in res.body);
  });
  it("honours a well-formed X-Request-Id and mints one otherwise", async () => {
    const honoured = await fetch(base + "/health/live", { headers: { "X-Request-Id": "req-abc-12345" } });
    assert.strictEqual(honoured.headers.get("x-request-id"), "req-abc-12345");
    const minted = await fetch(base + "/health/live", { headers: { "X-Request-Id": "bad id!" } });
    assert.match(minted.headers.get("x-request-id") || "", /^[0-9a-f-]{36}$/);
  });
  it("GET /api/v1/metrics/prometheus serves text exposition", async () => {
    const res = await fetch(base + "/api/v1/metrics/prometheus");
    assert.match(res.headers.get("content-type") || "", /text\/plain/);
    const text = await res.text();
    assert.match(text, /sowft_ocr_jobs_started_total/);
    assert.match(text, /sowft_process_uptime_seconds/);
  });
  it("GET /api/v1/usage reflects earlier requests", async () => {
    const res = await reqJson("GET", "/api/v1/usage");
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.total >= 2);
    assert.ok(res.body.routes.some((r) => r.route === "/health/live"));
  });
});

describe("POST /text/detect-language", () => {
  async function detect(text) {
    const res = await fetch(base + "/text/detect-language", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: text,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  it("detects Arabic, French, English and mixed text", async () => {
    const ar = await detect("هذا نص عربي لاختبار كشف اللغة");
    assert.strictEqual(ar.status, 200);
    assert.strictEqual(ar.body.language, "ara");
    assert.strictEqual(ar.body.containsArabic, true);
    assert.strictEqual(ar.body.direction, "rtl");

    const fr = await detect("Bonjour, ceci est un texte en français avec des accents: élève, façade, Noël.");
    assert.strictEqual(fr.body.language, "fra");

    const en = await detect("Hello, this is an English text and we say thank you for the help.");
    assert.strictEqual(en.body.language, "eng");

    const mixed = await detect("Hello world هذا نص عربي mixed content هنا أيضا more text");
    assert.strictEqual(mixed.body.language, "mixed");
  });
  it("rejects empty text with 400", async () => {
    const res = await detect("   ");
    assert.strictEqual(res.status, 400);
  });
});

describe("session inventory", () => {
  it("GET /auth/config exposes the password policy", async () => {
    const res = await reqJson("GET", "/auth/config");
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.passwordPolicy.minLength, 8);
    assert.ok(res.body.passwordPolicy.usernamePattern.includes("A-Za-z0-9"));
  });
  it("lists own sessions by prefix only and revokes by prefix", async () => {
    const one = await reqJson("POST", "/auth/login", { username: "admin", password: "Admin@123" });
    assert.strictEqual(one.status, 200);
    const two = await reqJson("POST", "/auth/login", { username: "admin", password: "Admin@123" });
    assert.ok(two.body.token);

    const anon = await reqJson("GET", "/auth/sessions");
    assert.strictEqual(anon.status, 401);

    const list = await reqJson("GET", "/auth/sessions", undefined, { Authorization: `Bearer ${one.body.token}` });
    assert.strictEqual(list.status, 200);
    assert.ok(Array.isArray(list.body.sessions));
    assert.ok(list.body.sessions.some((s) => s.current === true));
    assert.ok(list.body.sessions.every((s) => s.tokenPrefix.length === 8));
    assert.ok(!list.text.includes(one.body.token), "full token never exposed");
    assert.ok(!list.text.includes(two.body.token), "full token never exposed");

    const revoke = await reqJson("DELETE", `/auth/sessions/${two.body.token.slice(0, 8)}`, undefined, { Authorization: `Bearer ${one.body.token}` });
    assert.strictEqual(revoke.status, 204);
    const me = await reqJson("GET", "/auth/me", undefined, { Authorization: `Bearer ${two.body.token}` });
    assert.strictEqual(me.status, 401);

    const missing = await reqJson("DELETE", "/auth/sessions/deadbeef", undefined, { Authorization: `Bearer ${one.body.token}` });
    assert.strictEqual(missing.status, 404);
  });
});

describe("OCR formats and idempotency", () => {
  async function postOcr({ format, idemKey }) {
    const png = await makeTextImagePng();
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "hello.png");
    form.append("lang", "eng");
    if (format) form.append("format", format);
    const headers = idemKey ? { "Idempotency-Key": idemKey } : {};
    return fetch(base + "/ocr", { method: "POST", body: form, headers });
  }
  it("format=txt returns plain text with a download disposition", { timeout: 300000 }, async () => {
    const res = await postOcr({ format: "txt" });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/plain/);
    assert.match(res.headers.get("content-disposition") || "", /ocr\.txt/);
    assert.match(await res.text(), /hello/i);
  });
  it("format=tsv returns Tesseract-style TSV", { timeout: 300000 }, async () => {
    const res = await postOcr({ format: "tsv" });
    assert.strictEqual(res.status, 200);
    const text = await res.text();
    assert.ok(text.startsWith("level\tpage_num\tblock_num"));
    assert.match(text, /hello/i);
  });
  it("rejects an unsupported format with 400", async () => {
    const res = await postOcr({ format: "xml" });
    assert.strictEqual(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Unsupported format/);
  });
  it("replays the cached response for a repeated Idempotency-Key", { timeout: 300000 }, async () => {
    const key = `idem-${process.pid}-${Date.now()}`;
    const first = await postOcr({ format: "txt", idemKey: key });
    assert.strictEqual(first.status, 200);
    assert.notStrictEqual(first.headers.get("idempotency-replayed"), "true");
    const firstBody = await first.text();

    const second = await postOcr({ format: "txt", idemKey: key });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.headers.get("idempotency-replayed"), "true");
    assert.strictEqual(await second.text(), firstBody);
  });
});

describe("document bulk-delete and checksum", () => {
  it("checksums stored content and bulk-deletes skipping unknown ids", async () => {
    const content = Buffer.from("checksum me");
    const created = await reqJson("POST", "/api/v1/documents", {
      title: "Enterprise Checksum Doc",
      tenantId: "default",
      content: content.toString("base64"),
    }, adminHeaders);
    assert.strictEqual(created.status, 201);
    const id = created.body.document.id;

    const sumRes = await reqJson("GET", `/api/v1/documents/${id}/checksum`, undefined, adminHeaders);
    assert.strictEqual(sumRes.status, 200);
    assert.strictEqual(sumRes.body.algo, "sha256");
    assert.strictEqual(sumRes.body.sha256, crypto.createHash("sha256").update(content).digest("hex"));
    assert.strictEqual(sumRes.body.size, content.length);

    const bad = await reqJson("POST", "/api/v1/documents/bulk-delete", { ids: [] }, adminHeaders);
    assert.strictEqual(bad.status, 400);

    const bulk = await reqJson("POST", "/api/v1/documents/bulk-delete", { ids: [id, "doc-does-not-exist"] }, adminHeaders);
    assert.strictEqual(bulk.status, 200);
    assert.deepStrictEqual(bulk.body.deleted, [id]);
    assert.deepStrictEqual(bulk.body.notFound, ["doc-does-not-exist"]);

    // Soft delete: the record remains for audit with status "deleted".
    const gone = await reqJson("GET", `/api/v1/documents/${id}`, undefined, adminHeaders);
    assert.strictEqual(gone.status, 200);
    assert.strictEqual(gone.body.document.status, "deleted");
  });
});

describe("form-template and zone-set export/import", () => {
  const stamp = `${process.pid}`;
  it("imports templates, skips duplicates, and never honours a forged predefined flag", async () => {
    const payload = {
      templates: [{
        name: `Enterprise Import Template ${stamp}`,
        predefined: true,
        fields: [{ name: "total", label: "Total:", box: { x: 0.1, y: 0.8, width: 0.4, height: 0.1 } }],
      }],
    };
    const first = await reqJson("POST", "/api/v1/form-templates/import", payload, adminHeaders);
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.created.length, 1);
    assert.deepStrictEqual(first.body.errors, []);

    const list = await reqJson("GET", "/api/v1/form-templates", undefined, adminHeaders);
    const made = (list.body.templates || list.body.formTemplates || []).find((t) => t.name === payload.templates[0].name);
    assert.ok(made, "imported template is listed");
    assert.ok(!made.predefined, "predefined flag was stripped");

    const second = await reqJson("POST", "/api/v1/form-templates/import", payload, adminHeaders);
    assert.strictEqual(second.status, 201);
    assert.strictEqual(second.body.created.length, 0);
    assert.ok(second.body.skipped.length >= 1);

    const exported = await reqJson("GET", "/api/v1/form-templates/export", undefined, adminHeaders);
    assert.strictEqual(exported.status, 200);
    assert.strictEqual(exported.body.format, "sowft-form-templates");
    assert.ok(exported.body.templates.some((t) => t.name === payload.templates[0].name));
    assert.ok(exported.body.templates.every((t) => !t.predefined));
  });
  it("imports zone sets and exports them back", async () => {
    const payload = {
      zoneSets: [{ name: `Enterprise Zones ${stamp}`, zones: [{ name: "header", x: 0, y: 0, width: 1, height: 0.3 }] }],
    };
    const first = await reqJson("POST", "/api/v1/ocr/zone-sets/import", payload, adminHeaders);
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.created.length, 1);

    const second = await reqJson("POST", "/api/v1/ocr/zone-sets/import", payload, adminHeaders);
    assert.strictEqual(second.body.created.length, 0);
    assert.ok(second.body.skipped.length >= 1);

    const exported = await reqJson("GET", "/api/v1/ocr/zone-sets/export", undefined, adminHeaders);
    assert.strictEqual(exported.status, 200);
    assert.strictEqual(exported.body.format, "sowft-zone-sets");
    assert.ok(exported.body.zoneSets.some((s) => s.name === payload.zoneSets[0].name));
  });
  it("rejects imports of more than 100 items", async () => {
    const many = { templates: Array.from({ length: 101 }, (_, i) => ({ name: `bulk-${i}`, fields: [{ name: "f", box: { x: 0, y: 0, width: 0.5, height: 0.1 } }] })) };
    const res = await reqJson("POST", "/api/v1/form-templates/import", many, adminHeaders);
    assert.strictEqual(res.status, 400);
  });
});

describe("UI: command palette, shortcuts, theme, PWA", () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
  it("index.html links the manifest, theme-color and icon", () => {
    const html = read("public/ui/index.html");
    assert.match(html, /rel="manifest" href="manifest\.webmanifest"/);
    assert.match(html, /name="theme-color" content="#2563eb"/);
    assert.match(html, /rel="icon" href="icons\/icon\.svg"/);
  });
  it("manifest is valid JSON with icons and standalone display", () => {
    const manifest = JSON.parse(read("public/ui/manifest.webmanifest"));
    assert.ok(manifest.name && manifest.short_name);
    assert.strictEqual(manifest.display, "standalone");
    assert.ok(manifest.icons.some((i) => i.src === "icons/icon.svg"));
  });
  it("service worker caches only static UI assets, network-first", () => {
    const sw = read("public/ui/sw.js");
    assert.match(sw, /CACHEABLE_PREFIXES/);
    assert.match(sw, /request\.method !== "GET"/);
    assert.match(sw, /caches\.match\(request\)/);
    assert.ok(fs.existsSync(path.join(ROOT, "public/ui/icons/icon.svg")));
  });
  it("app.js registers the SW, follows OS theme, persists choice, and ships palette + shortcuts", () => {
    const appJs = read("public/ui/js/app.js");
    assert.match(appJs, /serviceWorker.*register\("\/sw\.js"\)/);
    assert.match(appJs, /prefers-color-scheme: dark/);
    assert.match(appJs, /localStorage\.setItem\("sowftTheme"/);
    assert.match(appJs, /data-palette-route/);
    assert.match(appJs, /ctrlKey \|\| e\.metaKey/);
    assert.ok(!appJs.includes("onclick="), "no inline handlers (CSP-safe)");
  });
  it("palette, manifest and SW are served over HTTP", async () => {
    const sw = await fetch(base + "/sw.js");
    assert.strictEqual(sw.status, 200);
    const manifest = await fetch(base + "/manifest.webmanifest");
    assert.strictEqual(manifest.status, 200);
    const icon = await fetch(base + "/icons/icon.svg");
    assert.strictEqual(icon.status, 200);
  });
});
