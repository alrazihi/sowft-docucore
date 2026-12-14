/**
 * Mobile camera scan tests (static + helper unit).
 *
 * The live getUserMedia flow is exercised manually/CDP with a fake
 * camera device; here we pin the wiring: helper script loaded before
 * the screens, scan buttons in Inbox/OCR Studio, capture attributes
 * on image-only inputs, CSP-safe bindings (no inline handlers), and
 * the pure filename/support helpers.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const indexHtml = read("public/ui/index.html");
const mobileScan = read("public/ui/js/mobile-scan.js");
const inbox = read("public/ui/js/screens/inbox.js");
const ocrStudio = read("public/ui/js/screens/ocr-studio.js");
const zoneTemplates = read("public/ui/js/screens/zone-templates.js");
const css = read("public/ui/css/design-system.css");

describe("mobile-scan helper (unit)", () => {
  it("loads in Node and exposes the scan API", () => {
    require("../public/ui/js/mobile-scan");
    const M = globalThis.MobileScan;
    assert.ok(M, "global.MobileScan registered");
    for (const fn of ["isSupported", "openCamera", "captureFrame", "scanFileName"]) {
      assert.strictEqual(typeof M[fn], "function", fn);
    }
    assert.strictEqual(M.MAX_WIDTH, 1920);
  });

  it("isSupported() is false without mediaDevices", () => {
    assert.strictEqual(globalThis.MobileScan.isSupported(), false);
  });

  it("scanFileName formats a timestamped PNG name", () => {
    assert.strictEqual(globalThis.MobileScan.scanFileName(new Date(2026, 11, 14, 9, 5, 3)), "scan-20261214-090503.png");
    assert.match(globalThis.MobileScan.scanFileName(), /^scan-\d{8}-\d{6}\.png$/);
  });

  it("builds a PNG File from the video frame with width capped at 1920", () => {
    assert.match(mobileScan, /canvas\.toBlob/);
    assert.match(mobileScan, /image\/png/);
    assert.match(mobileScan, /MAX_WIDTH \/ video\.videoWidth/);
    assert.match(mobileScan, /new File\(\[blob\]/);
  });
});

describe("mobile-scan wiring (static)", () => {
  it("loads mobile-scan.js before the screens in index.html", () => {
    const helper = indexHtml.indexOf("js/mobile-scan.js");
    assert.ok(helper > 0, "script tag present");
    assert.ok(helper < indexHtml.indexOf("js/screens/inbox.js"), "before inbox screen");
    assert.ok(helper < indexHtml.indexOf("js/screens/ocr-studio.js"), "before ocr-studio screen");
    assert.ok(helper < indexHtml.indexOf("js/app.js"), "before app bootstrap");
  });

  it("uses the rear camera first, with switch/torch/capture/retake flow", () => {
    assert.match(mobileScan, /facingMode:\s*\{\s*ideal:\s*facing\s*\}/);
    assert.match(mobileScan, /"environment"/);
    assert.match(mobileScan, /getUserMedia/);
    assert.match(mobileScan, /playsinline/);
    for (const id of ["msCaptureBtn", "msSwitch", "msTorch", "msRetake", "msUseBtn", "msCancel", "msVideo", "msPreview"]) {
      assert.ok(mobileScan.includes(`id="${id}"`) || mobileScan.includes(`#${id}`), `missing #${id}`);
    }
    assert.doesNotMatch(mobileScan, /onclick\s*=/);
  });

  it("explains the secure-context fallback when live capture is unavailable", () => {
    assert.match(mobileScan, /isSecureContext/);
    assert.match(inbox, /secure context/);
  });

  it("Inbox offers camera scan into the same upload flow", () => {
    assert.match(inbox, /id="scanBtn"/);
    assert.match(inbox, /MobileScan\.openCamera/);
    // Captured file lands in state.files and goes through uploadAll().
    assert.match(inbox, /state\.files = \[file\];[\s\S]*uploadAll\(\)/);
  });

  it("OCR Studio offers camera scan into the viewer", () => {
    assert.match(ocrStudio, /id="scanBtn"/);
    assert.match(ocrStudio, /scanFromCamera/);
    assert.match(ocrStudio, /MobileScan\.openCamera/);
    assert.match(ocrStudio, /UIStore\.setLastFile\(file\)/);
  });

  it("image-only form inputs offer the native camera picker", () => {
    assert.match(zoneTemplates, /id="ftDetectFile"[^>]*capture="environment"/);
    assert.match(zoneTemplates, /id="ftExtractFile"[^>]*capture="environment"/);
  });

  it("scan overlay is styled as a full-screen narrow-safe dialog", () => {
    assert.match(css, /\.scan-overlay\s*\{[^}]*position:\s*fixed/);
    assert.match(css, /\.scan-panel\s*\{[^}]*min\(560px,\s*100%\)/);
    assert.match(css, /\.scan-stage video/);
    assert.match(css, /body\.scan-open\s*\{[^}]*overflow:\s*hidden/);
  });
});
