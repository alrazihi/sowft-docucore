/**
 * Modular entry-point parity — app.modular.js must serve the bundled
 * UI and the same auth/ops surface as app.js (login/register/me/
 * logout/sessions, per-user key -> RBAC translation, loopback dev
 * shim, health/version probes, metrics/usage), with mode "modular".
 * Isolated temp user store; dev shim env toggled per-test.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-modular-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key,test-reviewer-key,user-reader-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin,test-reviewer-key=reviewer,user-reader-key=reader";
process.env.RATE_LIMIT_MAX = "1000";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { app, validateProductionSecrets } = require("../app.modular");

let server;
let base;
let adminSession;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // bootstrap() mounts the /api/v1 routers asynchronously; wait for health.
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(base + "/api/v1/health");
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error("modular bootstrap did not become healthy");
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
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

describe("modular UI serving", () => {
  it("serves the bundled UI at / with PWA assets", async () => {
    const home = await fetch(base + "/");
    assert.strictEqual(home.status, 200);
    const html = await home.text();
    assert.match(html, /manifest\.webmanifest/);
    assert.match(html, /Sowft DocuCore/);

    const sw = await fetch(base + "/sw.js");
    assert.strictEqual(sw.status, 200);
    const manifest = await fetch(base + "/manifest.webmanifest");
    assert.strictEqual(manifest.status, 200);
    const appJs = await fetch(base + "/js/app.js");
    assert.strictEqual(appJs.status, 200);
    assert.match(appJs.headers.get("cache-control") || "", /no-cache/);
  });
  it("SPA fallback serves index.html for deep links but not API paths", async () => {
    const deep = await fetch(base + "/some/deep/link");
    assert.strictEqual(deep.status, 200);
    assert.match(await deep.text(), /Sowft DocuCore/);
    const apiUnknown = await fetch(base + "/api/v1/definitely-not-a-route");
    assert.strictEqual(apiUnknown.status, 404);
    const apiUnknownBody = await apiUnknown.text();
    assert.ok(!apiUnknownBody.includes('data-theme="light"'), "unknown API paths must not serve the SPA");
  });
  it("dev-seed.js is an inert stub without UI_DEV_API_KEY, seeds when set for loopback", async () => {
    const stub = await fetch(base + "/js/dev-seed.js");
    assert.strictEqual(stub.status, 200);
    assert.match(await stub.text(), /no dev API key configured/);

    process.env.UI_DEV_API_KEY = "test-admin-key";
    try {
      const seeded = await fetch(base + "/js/dev-seed.js");
      const text = await seeded.text();
      assert.match(text, /localStorage\.setItem\("sowftApiKey","test-admin-key"\)/);
      assert.match(seeded.headers.get("cache-control") || "", /no-store/);
    } finally {
      delete process.env.UI_DEV_API_KEY;
    }
  });
});

describe("modular probes and ops endpoints", () => {
  it("reports health/version with mode modular", async () => {
    const health = await reqJson("GET", "/health");
    assert.deepStrictEqual(
      { status: health.body.status, service: health.body.service },
      { status: "ok", service: "multilingual-ocr-service" }
    );
    const live = await reqJson("GET", "/health/live");
    assert.strictEqual(live.body.status, "ok");
    const ready = await reqJson("GET", "/health/ready");
    assert.strictEqual(ready.status, 200);
    assert.strictEqual(ready.body.status, "ready");
    assert.strictEqual(ready.body.checks.persistence, "memory");
    const ver = await reqJson("GET", "/version");
    assert.strictEqual(ver.status, 200);
    assert.strictEqual(ver.body.mode, "modular");
    assert.ok(ver.body.version);
    const api = await reqJson("GET", "/api");
    assert.strictEqual(api.body.mode, "modular");
    assert.ok(api.body.endpoints.includes("/auth/login"));
    const v1 = await reqJson("GET", "/api/v1/health");
    assert.strictEqual(v1.body.mode, "modular");
  });
  it("honours/mints X-Request-Id", async () => {
    const honoured = await fetch(base + "/health/live", { headers: { "X-Request-Id": "req-modular-1" } });
    assert.strictEqual(honoured.headers.get("x-request-id"), "req-modular-1");
    const minted = await fetch(base + "/health/live");
    assert.match(minted.headers.get("x-request-id") || "", /^[0-9a-f-]{36}$/);
  });
  it("serves metrics, prometheus, usage and engines health", async () => {
    const metrics = await reqJson("GET", "/api/v1/metrics");
    assert.strictEqual(metrics.status, 200);
    assert.ok("started" in metrics.body && "completed" in metrics.body);
    const prom = await fetch(base + "/api/v1/metrics/prometheus");
    assert.match(prom.headers.get("content-type") || "", /text\/plain/);
    assert.match(await prom.text(), /sowft_ocr_jobs_started_total/);
    const usage = await reqJson("GET", "/api/v1/usage");
    assert.strictEqual(usage.status, 200);
    assert.ok(usage.body.total >= 2);
    const engines = await reqJson("GET", "/api/v1/engines/health");
    assert.strictEqual(engines.status, 200);
    assert.ok(engines.body.tesseract && engines.body.paddleocr);
    assert.ok("available" in engines.body.paddleocr);
  });
  it("validateProductionSecrets matches app.js behaviour", () => {
    assert.deepStrictEqual(validateProductionSecrets({
      API_KEYS: "real-key-123", OAUTH_SECRET: "a-very-long-real-secret-value",
    }), []);
    assert.ok(validateProductionSecrets({}).length >= 2);
  });
});

describe("modular auth parity", () => {
  it("config exposes password policy and seed users", async () => {
    const cfg = await reqJson("GET", "/auth/config");
    assert.strictEqual(cfg.status, 200);
    assert.strictEqual(cfg.body.enabled, true);
    assert.strictEqual(cfg.body.passwordPolicy.minLength, 8);
    assert.ok(cfg.body.seedUsers.some((u) => u.username === "admin"));
  });
  it("login rejects bad credentials and issues a session + sk_ key", async () => {
    const bad = await reqJson("POST", "/auth/login", { username: "admin", password: "nope-nope" });
    assert.strictEqual(bad.status, 401);
    const ok = await reqJson("POST", "/auth/login", { username: "admin", password: "Admin@123" });
    assert.strictEqual(ok.status, 200);
    assert.ok(ok.body.token);
    assert.ok(ok.body.apiKey.startsWith("sk_"));
    assert.strictEqual(ok.body.user.role, "admin");
    adminSession = ok.body;
  });
  it("GET /auth/me resolves bearer token and user apiKey", async () => {
    const byToken = await reqJson("GET", "/auth/me", undefined, { Authorization: `Bearer ${adminSession.token}` });
    assert.strictEqual(byToken.status, 200);
    assert.strictEqual(byToken.body.user.username, "admin");
    assert.strictEqual(byToken.body.apiAccess, true);
    const byKey = await reqJson("GET", "/auth/me", undefined, { "x-api-key": adminSession.apiKey });
    assert.strictEqual(byKey.status, 200);
    const anon = await reqJson("GET", "/auth/me");
    assert.strictEqual(anon.status, 401);
  });
  it("translates the user sk_ key to the admin RBAC key for /api/v1", async () => {
    const res = await reqJson("GET", "/api/v1/documents?size=1", undefined, { "x-api-key": adminSession.apiKey });
    assert.strictEqual(res.status, 200, `expected translated admin access, got ${res.status}: ${res.text.slice(0, 200)}`);
  });
  it("registers a reader and lists/revokes sessions by prefix", async () => {
    const username = `moduser${process.pid}`;
    const reg = await reqJson("POST", "/auth/register", { username, password: "password-123" });
    assert.strictEqual(reg.status, 201);
    assert.strictEqual(reg.body.user.role, "reader");

    const second = await reqJson("POST", "/auth/login", { username, password: "password-123" });
    assert.ok(second.body.token);
    const list = await reqJson("GET", "/auth/sessions", undefined, { Authorization: `Bearer ${reg.body.token}` });
    assert.strictEqual(list.status, 200);
    assert.ok(list.body.sessions.length >= 2);
    assert.ok(!list.text.includes(second.body.token));

    const revoke = await reqJson("DELETE", `/auth/sessions/${second.body.token.slice(0, 8)}`, undefined, { Authorization: `Bearer ${reg.body.token}` });
    assert.strictEqual(revoke.status, 204);
    const me = await reqJson("GET", "/auth/me", undefined, { Authorization: `Bearer ${second.body.token}` });
    assert.strictEqual(me.status, 401);
  });
  it("logout destroys the session", async () => {
    const login = await reqJson("POST", "/auth/login", { username: "reviewer", password: "Reviewer@123" });
    assert.strictEqual(login.status, 200);
    const out = await reqJson("POST", "/auth/logout", undefined, { Authorization: `Bearer ${login.body.token}` });
    assert.strictEqual(out.status, 204);
    const me = await reqJson("GET", "/auth/me", undefined, { Authorization: `Bearer ${login.body.token}` });
    assert.strictEqual(me.status, 401);
  });
  it("dev shim fills the admin dev key for credential-less loopback /api/v1 calls", async () => {
    process.env.UI_DEV_API_KEY = "test-admin-key";
    try {
      const res = await reqJson("GET", "/api/v1/documents?size=1");
      assert.strictEqual(res.status, 200, `expected dev shim access, got ${res.status}`);
    } finally {
      delete process.env.UI_DEV_API_KEY;
    }
  });
});

describe("modular OCR metrics wiring", () => {
  async function postOcr(png, lang) {
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "hello.png");
    form.append("lang", lang);
    return fetch(base + "/api/v1/ocr", { method: "POST", body: form });
  }
  it("does not count validation failures as OCR jobs", async () => {
    const before = await reqJson("GET", "/api/v1/metrics");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200"><rect width="100%" height="100%" fill="white"/></svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const res = await postOcr(png, "zzz");
    assert.strictEqual(res.status, 400);
    const after = await reqJson("GET", "/api/v1/metrics");
    assert.strictEqual(after.body.started, before.body.started);
  });
  it("counts a successful OCR job", { timeout: 300000 }, async () => {
    const before = await reqJson("GET", "/api/v1/metrics");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
      `<rect width="100%" height="100%" fill="white"/>` +
      `<text x="60" y="230" font-family="Arial, sans-serif" font-size="120" fill="black">Hello DocuCore</text></svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const res = await postOcr(png, "eng");
    assert.strictEqual(res.status, 200, `expected 200, got ${res.status}`);
    const after = await reqJson("GET", "/api/v1/metrics");
    assert.strictEqual(after.body.started, before.body.started + 1);
    assert.strictEqual(after.body.completed, before.body.completed + 1);
  });
});
