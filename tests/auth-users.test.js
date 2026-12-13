/**
 * Local user accounts tests — seeded login, registration, session
 * lifecycle, and per-user apiKey -> RBAC role translation on /api/v1.
 * Uses an isolated temp user store; deletes UI_DEV_API_KEY so the
 * loopback dev shim cannot mask the translation behaviour.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-users-test-${process.pid}.json`);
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

const { createUserStore } = require("../src/modules/auth/user-store");
const { app, getScheduler } = require("../app");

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

async function req(method, pathname, body, headers = {}) {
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

describe("user store (unit)", () => {
  it("seeds demo users, hashes passwords, and authenticates", () => {
    const store = createUserStore(path.join(os.tmpdir(), `docucore-store-unit-${process.pid}.json`));
    try {
      assert.ok(store.count() >= 3, "seed users created");
      const admin = store.authenticate("admin", "Admin@123");
      assert.ok(admin, "seed admin authenticates");
      assert.strictEqual(admin.role, "admin");
      assert.strictEqual(store.authenticate("admin", "wrong-password"), null);
      assert.ok(admin.apiKey.startsWith("sk_"), "user gets a generated apiKey");
      assert.strictEqual(store.findByApiKey(admin.apiKey).username, "admin");
      // Persisted file must not contain a plaintext seed password.
      const raw = fs.readFileSync(store.storePath, "utf8");
      assert.ok(!raw.includes("Admin@123"), "passwords are hashed at rest");
    } finally {
      try { fs.unlinkSync(store.storePath); } catch {}
    }
  });

  it("registers readers and rejects duplicates / weak passwords", () => {
    const store = createUserStore(path.join(os.tmpdir(), `docucore-store-unit2-${process.pid}.json`));
    try {
      const rec = store.register({ username: "newbie", password: "password-123", displayName: "New B" });
      assert.strictEqual(rec.role, "reader");
      assert.ok(store.authenticate("newbie", "password-123"));
      assert.throws(() => store.register({ username: "NEWBIE", password: "password-123" }), /already registered/);
      assert.throws(() => store.register({ username: "weakpw", password: "short" }), /at least 8/);
    } finally {
      try { fs.unlinkSync(store.storePath); } catch {}
    }
  });
});

describe("auth endpoints (HTTP)", () => {
  let adminSession;
  let readerSession;

  it("GET /auth/config lists the seed accounts", async () => {
    const { status, body } = await req("GET", "/auth/config");
    assert.strictEqual(status, 200);
    const names = body.seedUsers.map((u) => u.username);
    assert.deepStrictEqual(names.sort(), ["admin", "reviewer", "viewer"]);
    const admin = body.seedUsers.find((u) => u.username === "admin");
    assert.strictEqual(admin.role, "admin");
  });

  it("POST /auth/login accepts seed credentials and rejects bad ones", async () => {
    const bad = await req("POST", "/auth/login", { username: "admin", password: "nope-nope" });
    assert.strictEqual(bad.status, 401);
    assert.match(bad.body.error, /Invalid username or password/);

    const ok = await req("POST", "/auth/login", { username: "admin", password: "Admin@123" });
    assert.strictEqual(ok.status, 200);
    assert.ok(ok.body.token, "session token issued");
    assert.ok(ok.body.apiKey.startsWith("sk_"), "per-user apiKey issued");
    assert.strictEqual(ok.body.user.username, "admin");
    assert.strictEqual(ok.body.user.role, "admin");
    adminSession = ok.body;
  });

  it("POST /auth/register creates a reader who can log in", async () => {
    const created = await req("POST", "/auth/register", { username: "alice", password: "alice-pass-1", displayName: "Alice" });
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.body.user.role, "reader");
    readerSession = created.body;

    const dup = await req("POST", "/auth/register", { username: "alice", password: "alice-pass-1" });
    assert.strictEqual(dup.status, 409);

    const weak = await req("POST", "/auth/register", { username: "bob", password: "short" });
    assert.strictEqual(weak.status, 400);
    assert.match(weak.body.error, /at least 8/);
  });

  it("GET /auth/me resolves the session token", async () => {
    const me = await req("GET", "/auth/me", undefined, { Authorization: `Bearer ${adminSession.token}` });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.body.user.username, "admin");
    assert.strictEqual(me.body.apiAccess, true);

    const anon = await req("GET", "/auth/me");
    assert.strictEqual(anon.status, 401);
  });

  it("per-user apiKeys are translated to same-role env keys on /api/v1", async () => {
    // Admin user key -> admin env key: full access.
    const asAdmin = await req("GET", "/api/v1/documents?size=1", undefined, { "x-api-key": adminSession.apiKey });
    assert.strictEqual(asAdmin.status, 200, `admin: ${JSON.stringify(asAdmin.body)}`);

    // Reader user key -> reader env key: reads ok, writes denied (role fidelity).
    const asReader = await req("GET", "/api/v1/documents?size=1", undefined, { "x-api-key": readerSession.apiKey });
    assert.strictEqual(asReader.status, 200, `reader read: ${JSON.stringify(asReader.body)}`);

    const writeForm = new FormData();
    writeForm.append("title", "Reader attempt");
    const res = await fetch(`${base}/api/v1/documents`, {
      method: "POST",
      headers: { "x-api-key": readerSession.apiKey },
      body: writeForm,
    });
    assert.strictEqual(res.status, 403, "reader must not gain admin write via translation");
  });

  it("POST /auth/logout invalidates the session", async () => {
    const out = await req("POST", "/auth/logout", undefined, { Authorization: `Bearer ${readerSession.token}` });
    assert.strictEqual(out.status, 204);
    const me = await req("GET", "/auth/me", undefined, { Authorization: `Bearer ${readerSession.token}` });
    assert.strictEqual(me.status, 401);
  });
});
