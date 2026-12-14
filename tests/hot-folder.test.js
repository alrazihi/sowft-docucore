/**
 * Hot-folder ingestion (Bulk 4) — polling watcher that waits for
 * files to stabilise, OCRs them through the injected processor,
 * moves them to done/ or error/, and keeps a run log. Unit tests use
 * a fake OCR processor; the integration test runs the real app.js
 * pipeline (OCR + Bulk 2 duplicates + Bulk 3 validation/routing +
 * registration). Endpoint tests cover /api/v1/hot-folder/*.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-hotfolder-test-${process.pid}.json`);
try { fs.unlinkSync(tmpUsers); } catch {}
process.env.USERS_STORE_PATH = tmpUsers;
process.env.API_KEYS = "test-admin-key,user-reader-key";
process.env.RBAC_ASSIGNMENTS = "test-admin-key=admin,user-reader-key=reader";
process.env.RATE_LIMIT_MAX = "1000";
delete process.env.UI_DEV_API_KEY;
delete process.env.SEED_USERS;
delete process.env.NODE_ENV;
delete process.env.HOT_FOLDER_DIR;
delete process.env.HOT_FOLDER_LANG;

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const hf = require("../src/modules/ingestion/hot-folder");
const { app, getScheduler, ocrHotFolderFile } = require("../app");
const { repository } = require("../src/modules/document-repository/http-adapter");

const adminHeaders = { "x-api-key": "test-admin-key" };

let server;
let base;
const tmpDirs = [];

function makeTmpDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `docucore-hotfolder-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor(fn, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return fn();
}

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { await getScheduler().terminate(); } catch {}
  try { fs.unlinkSync(tmpUsers); } catch {}
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("hot-folder helpers (unit)", () => {
  it("isCandidateFileName accepts documents and rejects temps/partials/hidden", () => {
    assert.strictEqual(hf.isCandidateFileName("scan.png"), true);
    assert.strictEqual(hf.isCandidateFileName("photo.JPEG"), true);
    assert.strictEqual(hf.isCandidateFileName("invoice.pdf"), true);
    assert.strictEqual(hf.isCandidateFileName("notes.txt"), false);
    assert.strictEqual(hf.isCandidateFileName(".hidden.png"), false);
    assert.strictEqual(hf.isCandidateFileName("scan.png.tmp"), false);
    assert.strictEqual(hf.isCandidateFileName("scan.pdf.crdownload"), false);
    assert.strictEqual(hf.isCandidateFileName("~$scan.png"), false);
    assert.strictEqual(hf.isCandidateFileName("scan.png~"), false);
  });

  it("listCandidateFiles returns only top-level document files, sorted", () => {
    const dir = makeTmpDir("list");
    fs.writeFileSync(path.join(dir, "b.png"), "x");
    fs.writeFileSync(path.join(dir, "a.pdf"), "x");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    fs.mkdirSync(path.join(dir, "done"));
    fs.writeFileSync(path.join(dir, "done", "old.png"), "x");
    assert.deepStrictEqual(hf.listCandidateFiles(dir), ["a.pdf", "b.png"]);
    assert.deepStrictEqual(hf.listCandidateFiles(path.join(dir, "missing")), []);
  });

  it("uniqueDestPath suffixes collisions instead of overwriting", () => {
    const dir = makeTmpDir("unique");
    fs.mkdirSync(path.join(dir, "done"));
    assert.strictEqual(path.basename(hf.uniqueDestPath(path.join(dir, "done"), "a.png")), "a.png");
    fs.writeFileSync(path.join(dir, "done", "a.png"), "x");
    assert.strictEqual(path.basename(hf.uniqueDestPath(path.join(dir, "done"), "a.png")), "a-1.png");
    fs.writeFileSync(path.join(dir, "done", "a-1.png"), "x");
    assert.strictEqual(path.basename(hf.uniqueDestPath(path.join(dir, "done"), "a.png")), "a-2.png");
  });

  it("StabilityTracker needs unchanged signature across checks and stableMs", () => {
    const tracker = new hf.StabilityTracker({ stableMs: 1000, minChecks: 2 });
    const stat = { size: 100, mtimeMs: 5000 };
    assert.strictEqual(tracker.observe("f.png", stat, 10000), false);
    assert.strictEqual(tracker.observe("f.png", stat, 10400), false); // too soon
    assert.strictEqual(tracker.observe("f.png", stat, 11200), true);
    // A size change resets the stability window.
    const grown = { size: 200, mtimeMs: 6000 };
    assert.strictEqual(tracker.observe("f.png", grown, 12000), false);
    assert.strictEqual(tracker.observe("f.png", grown, 12500), false);
    assert.strictEqual(tracker.observe("f.png", grown, 13500), true);
  });

  it("createHotFolderService validates its options", () => {
    assert.throws(() => hf.createHotFolderService({}), /directory is required/);
    assert.throws(() => hf.createHotFolderService({ directory: "/tmp/x" }), /ocrFile processor is required/);
  });
});

describe("hot-folder service with fake OCR", () => {
  function fakeService(dir, ocrFile) {
    return hf.createHotFolderService({ directory: dir, stableMs: 0, minStableChecks: 2, ocrFile });
  }

  it("waits for stability, then moves success to done/ and failure to error/", async () => {
    const dir = makeTmpDir("flow");
    fs.writeFileSync(path.join(dir, "a.png"), "fake-a");
    fs.writeFileSync(path.join(dir, "b.png"), "fake-b");
    fs.writeFileSync(path.join(dir, "notes.txt"), "ignore");
    fs.writeFileSync(path.join(dir, "c.png.tmp"), "partial");
    const calls = [];
    const service = fakeService(dir, async (p) => {
      calls.push(path.basename(p));
      if (path.basename(p) === "b.png") throw new Error("OCR boom");
      return { text: "hello", confidence: 95, route: "auto-accept", validationValid: true };
    });

    const first = await service.scanOnce();
    assert.deepStrictEqual(first, { processed: 0, failed: 0, seen: 2, skipped: false });
    assert.deepStrictEqual(calls, []);

    const second = await service.scanOnce();
    assert.deepStrictEqual(second, { processed: 1, failed: 1, seen: 2, skipped: false });
    assert.deepStrictEqual(calls, ["a.png", "b.png"]);
    assert.ok(fs.existsSync(path.join(dir, "done", "a.png")));
    assert.ok(fs.existsSync(path.join(dir, "error", "b.png")));
    assert.ok(fs.existsSync(path.join(dir, "notes.txt")), "unsupported files stay put");
    assert.ok(fs.existsSync(path.join(dir, "c.png.tmp")), "partial files stay put");

    const log = service.getRunLog();
    assert.strictEqual(log.length, 2);
    const done = log.find((e) => e.file === "a.png");
    assert.strictEqual(done.status, "done");
    assert.strictEqual(done.confidence, 95);
    assert.strictEqual(done.route, "auto-accept");
    assert.strictEqual(done.validationValid, true);
    assert.strictEqual(done.textLength, 5);
    const failed = log.find((e) => e.file === "b.png");
    assert.strictEqual(failed.status, "error");
    assert.match(failed.error, /OCR boom/);

    const status = service.status();
    assert.strictEqual(status.processed, 1);
    assert.strictEqual(status.failed, 1);
    assert.strictEqual(status.running, false);
  });

  it("a file still being written is not processed until it stabilises", async () => {
    const dir = makeTmpDir("growing");
    const file = path.join(dir, "scan.png");
    fs.writeFileSync(file, "part1");
    const service = fakeService(dir, async () => ({ text: "x", confidence: 90, route: "auto-accept", validationValid: true }));

    await service.scanOnce(); // first observation
    fs.appendFileSync(file, "-part2"); // copy still in progress
    const afterGrowth = await service.scanOnce();
    assert.strictEqual(afterGrowth.processed, 0);
    assert.ok(fs.existsSync(file));

    const settled = await service.scanOnce();
    assert.strictEqual(settled.processed, 1);
    assert.ok(fs.existsSync(path.join(dir, "done", "scan.png")));
  });

  it("name collisions in done/ are suffixed, never overwritten", async () => {
    const dir = makeTmpDir("collision");
    fs.mkdirSync(path.join(dir, "done"), { recursive: true });
    fs.writeFileSync(path.join(dir, "done", "a.png"), "previous");
    fs.writeFileSync(path.join(dir, "a.png"), "fresh");
    const service = fakeService(dir, async () => ({ text: "x", confidence: 90 }));
    await service.scanOnce();
    await service.scanOnce();
    assert.strictEqual(fs.readFileSync(path.join(dir, "done", "a.png"), "utf8"), "previous");
    assert.strictEqual(fs.readFileSync(path.join(dir, "done", "a-1.png"), "utf8"), "fresh");
  });

  it("start() polls, processes dropped files, and stop() halts polling", async () => {
    const dir = makeTmpDir("polling");
    const service = hf.createHotFolderService({
      directory: dir,
      pollIntervalMs: 50,
      stableMs: 0,
      minStableChecks: 1,
      ocrFile: async () => ({ text: "x", confidence: 88, route: "auto-accept", validationValid: true }),
    });
    service.start();
    try {
      assert.strictEqual(service.status().running, true);
      fs.writeFileSync(path.join(dir, "dropped.png"), "bytes");
      const done = await waitFor(() => fs.existsSync(path.join(dir, "done", "dropped.png")), 10000);
      assert.ok(done, "dropped file reached done/");
    } finally {
      service.stop();
    }
    assert.strictEqual(service.status().running, false);
    assert.strictEqual(service.status().processed, 1);
  });
});

describe("hot-folder real OCR integration", () => {
  it("OCRs a dropped invoice image, registers it, and files it under done/", { timeout: 300000 }, async () => {
    const dir = makeTmpDir("real");
    const lines = ["TOTAL HT 1 000,00 DA", "TVA 19% 190,00 DA", "TOTAL TTC 1 190,00 DA"];
    const text = lines
      .map((l, i) => `<text x="60" y="${150 + i * 170}" font-family="Arial, sans-serif" font-size="84" fill="black">${l}</text>`)
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1700" height="620"><rect width="100%" height="100%" fill="white"/>${text}</svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    fs.writeFileSync(path.join(dir, "invoice.png"), png);

    const service = hf.createHotFolderService({
      directory: dir,
      stableMs: 0,
      minStableChecks: 2,
      ocrFile: ocrHotFolderFile,
    });
    const first = await service.scanOnce();
    assert.strictEqual(first.processed, 0, "first observation must not process yet");
    const second = await service.scanOnce();
    assert.strictEqual(second.processed, 1, JSON.stringify(service.getRunLog()));

    assert.ok(fs.existsSync(path.join(dir, "done", "invoice.png")));
    assert.ok(!fs.existsSync(path.join(dir, "invoice.png")));
    const entry = service.getRunLog()[0];
    assert.strictEqual(entry.status, "done");
    assert.ok(Number.isFinite(entry.confidence) && entry.confidence > 0, `confidence: ${entry.confidence}`);
    assert.ok(["auto-accept", "review"].includes(entry.route), `route: ${entry.route}`);
    assert.strictEqual(entry.validationValid, true);
    assert.ok(entry.textLength > 20, `textLength: ${entry.textLength}`);

    const docs = repository.listDocuments("default", { limit: 1000, offset: 0 });
    const registered = docs.find((d) => d.title === "invoice.png");
    assert.ok(registered, "document registered from hot folder");
    assert.strictEqual(registered.metadata.source, "hot-folder");
    assert.strictEqual(registered.metadata.validationValid, true);
    assert.ok(["auto-accept", "review"].includes(registered.metadata.route));
  });
});

describe("HTTP /api/v1/hot-folder endpoints", () => {
  it("reports disabled when HOT_FOLDER_DIR is unset", async () => {
    const status = await fetch(base + "/api/v1/hot-folder/status", { headers: adminHeaders });
    assert.strictEqual(status.status, 200);
    assert.deepStrictEqual(await status.json(), { enabled: false, running: false });

    const scan = await fetch(base + "/api/v1/hot-folder/scan", { method: "POST", headers: adminHeaders });
    assert.strictEqual(scan.status, 404);
  });

  it("reports status and scans when HOT_FOLDER_DIR is configured", async () => {
    const dir = makeTmpDir("endpoint");
    process.env.HOT_FOLDER_DIR = dir;
    try {
      const statusRes = await fetch(base + "/api/v1/hot-folder/status", { headers: adminHeaders });
      assert.strictEqual(statusRes.status, 200);
      const status = await statusRes.json();
      assert.strictEqual(status.enabled, true);
      assert.strictEqual(status.running, false);
      assert.strictEqual(status.directory, dir);
      assert.strictEqual(status.doneDir, path.join(dir, "done"));

      const scanRes = await fetch(base + "/api/v1/hot-folder/scan", { method: "POST", headers: adminHeaders });
      assert.strictEqual(scanRes.status, 200);
      const body = await scanRes.json();
      assert.strictEqual(body.summary.seen, 0);
      assert.strictEqual(body.status.enabled, undefined); // status() shape; enabled added by route layer only on GET
    } finally {
      delete process.env.HOT_FOLDER_DIR;
    }
  });
});
