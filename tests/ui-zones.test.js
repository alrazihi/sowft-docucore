/**
 * UI zones/pre/post tests — static checks that OCR Studio exposes zone
 * detection/setting, pre-OCR and post-OCR controls wired to the real
 * backend endpoints, with CSP-safe event bindings (no inline handlers),
 * and that the Zone Templates screen + NAV entry exist.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const studio = fs.readFileSync(path.join(root, "public/ui/js/screens/ocr-studio.js"), "utf8");
const templates = fs.readFileSync(path.join(root, "public/ui/js/screens/zone-templates.js"), "utf8");
const appJs = fs.readFileSync(path.join(root, "public/ui/js/app.js"), "utf8");
const indexHtml = fs.readFileSync(path.join(root, "public/ui/index.html"), "utf8");

describe("OCR Studio zones/pre/post UI", () => {
  it("exposes pre-OCR processing controls", () => {
    for (const id of ["preDeskew", "preThreshold", "preInvert", "preDenoise", "preTrim", "preSharpen", "preRotate"]) {
      assert.ok(studio.includes(`id="${id}"`), `missing #${id}`);
    }
  });

  it("exposes image-enhancement controls (contrast/gamma/blur/padding/PSM)", () => {
    for (const id of ["preContrast", "preGamma", "preBlur", "prePadding", "ocrPsm"]) {
      assert.ok(studio.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.ok(studio.includes('"adaptive"'), "threshold select must offer adaptive mode");
    assert.ok(studio.includes('form.append("psm"'), "PSM select must be sent with the OCR form");
    assert.ok(studio.includes("contrast:"), "collectPreprocessOptions must send contrast");
    assert.ok(studio.includes("gamma:"), "collectPreprocessOptions must send gamma");
    assert.ok(studio.includes("padding:"), "collectPreprocessOptions must send padding");
  });

  it("exposes post-OCR processing controls", () => {
    for (const id of ["postCollapse", "postEntities", "postMinConf", "postReplacements"]) {
      assert.ok(studio.includes(`id="${id}"`), `missing #${id}`);
    }
  });

  it("exposes the join-hyphenated post-processing control", () => {
    assert.ok(studio.includes('id="postJoinHyphenated"'), "missing #postJoinHyphenated");
    assert.ok(studio.includes("joinHyphenated:"), "collectPostprocessOptions must send joinHyphenated");
  });

  it("exposes zone detection/setting controls and overlay", () => {
    for (const id of ["zoneDetectBtn", "zoneAddBtn", "zoneClearBtn", "zoneList", "zoneLang", "zoneRunBtn", "zoneResult", "zoneOverlay"]) {
      assert.ok(studio.includes(id), `missing #${id}`);
    }
    assert.ok(studio.includes("/ocr/zones/detect"), "must call the zone detection endpoint");
    assert.ok(studio.includes('"/ocr"') || studio.includes("postForm(\"/ocr\""), "must post zone OCR to /ocr");
    assert.ok(studio.includes("data-zone-del"), "zone rows need delete controls");
    assert.ok(studio.includes("renderZoneOverlay"), "zone overlay renderer missing");
  });

  it("uses CSP-safe bindings (no inline handlers)", () => {
    assert.ok(!studio.includes("onclick="), "inline onclick violates CSP script-src-attr");
    assert.ok(studio.includes("addEventListener"), "expected addEventListener bindings");
  });
});

describe("Zone Templates screen", () => {
  it("registers SCREENS['zone-templates'] with load/render", () => {
    assert.ok(templates.includes('SCREENS["zone-templates"]'));
    require(path.join(root, "public/ui/js/store.js"));
    delete require.cache[require.resolve(path.join(root, "public/ui/js/screens/zone-templates.js"))];
    global.SCREENS = {};
    require(path.join(root, "public/ui/js/screens/zone-templates.js"));
    assert.strictEqual(typeof global.SCREENS["zone-templates"], "object");
    assert.strictEqual(typeof global.SCREENS["zone-templates"].load, "function");
  });

  it("calls the zone-sets CRUD endpoints", () => {
    assert.ok(templates.includes("/api/v1/ocr/zone-sets"));
    assert.ok(templates.includes("postJson"), "create must use POST");
    assert.ok(templates.includes("API.delete") || templates.includes(".delete("), "delete must use DELETE");
  });

  it("is wired into NAV and index.html scripts", () => {
    assert.ok(appJs.includes('id: "zone-templates"'), "NAV entry missing");
    assert.ok(indexHtml.includes("js/screens/zone-templates.js"), "script tag missing");
  });
});
