/**
 * Responsive-layout regression tests for the bundled UI.
 *
 * Measured defects on #/ocr-studio (CDP probe at 1600/1280/1024/768/
 * 560/420px): long buttons clipped ("Run OCR (zones & processing)",
 * "Analyze & normalize"), the Detect/Add/Clear button row exceeded
 * its panel, the viewer toolbar overflowed at 420px, and the
 * 3-column grid stayed 2-up down to 560px. These static assertions
 * pin the CSS rules that fixed them.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(
  path.join(__dirname, "..", "public", "ui", "css", "design-system.css"),
  "utf8"
);

describe("responsive UI rules", () => {
  it("buttons wrap text instead of clipping it", () => {
    assert.match(css, /\.btn\s*\{[^}]*white-space:\s*normal/);
    assert.match(css, /\.btn\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });

  it("flex gap rows wrap instead of overflowing their panel", () => {
    assert.match(css, /\.flex\.gap-2\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css, /\.flex\.gap-3\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it("card headers wrap their action groups", () => {
    assert.match(css, /\.card-header\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it("grid items can shrink below content size", () => {
    assert.match(css, /\.grid\s*>\s*\*\s*\{[^}]*min-width:\s*0/);
  });

  it("long words break inside cards and table cells", () => {
    assert.match(css, /\.card-body\s*\{[^}]*overflow-wrap:\s*break-word/);
    assert.match(css, /\.table th,\s*\.table td\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });

  it("single-column layout on narrow screens, incl. OCR Studio panels", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 560px)"));
    assert.match(narrow, /\.grid\.cols-3,\s*\.grid\.cols-4\s*\{[^}]*grid-template-columns:\s*1fr/);
    assert.match(narrow, /\.ocr-studio \.card\s*\{[^}]*max-width:\s*none\s*!important/);
  });

  it("form controls never exceed their container", () => {
    assert.match(css, /\.card select,\s*\.card textarea\s*\{[^}]*max-width:\s*100%/);
  });

  it("sidebar is collapsed by default with a persisted toggle", () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
    const appJs = read("public/ui/js/app.js");
    const indexHtml = read("public/ui/index.html");

    // Toggle button in the header, chevron icon from the sprite.
    assert.match(indexHtml, /id="sidebarToggle"/);
    // Default collapsed (anything but explicit "0" preference), persisted.
    assert.match(appJs, /localStorage\.getItem\(SIDEBAR_KEY\) !== "0"/);
    assert.match(appJs, /classList\.toggle\("collapsed", collapsed\)/);
    assert.match(appJs, /localStorage\.setItem\(SIDEBAR_KEY/);
    // Narrow screens: button toggles the off-canvas nav instead.
    assert.match(appJs, /innerWidth <= 900/);
    assert.match(appJs, /classList\.toggle\("nav-open"\)/);
    // Rail items keep accessible names via title tooltips.
    assert.match(appJs, /title="\$\{n\.label\}"/);
    // Collapsed rail alignment rules exist.
    assert.match(css, /\.ds-shell\.collapsed \.ds-nav-item\s*\{[^}]*justify-content:\s*center/);
  });
});
