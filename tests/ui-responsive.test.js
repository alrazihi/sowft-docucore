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

  it("header API Key button never letter-stacks in narrow panes", () => {
    // The global .btn rule wraps (for OCR Studio rows); the header pins
    // its text-bearing controls to one line and lets the search field
    // (flex: 1, min-width: 0) absorb shrinking instead.
    assert.match(css, /#apiKeyBtn\s*\{[^}]*white-space:\s*nowrap/);
    assert.match(css, /#apiKeyBtn\s*\{[^}]*flex-shrink:\s*0/);
    assert.match(css, /\.ds-header-search\s*\{[^}]*min-width:\s*0/);
    assert.match(css, /\.ds-header-right\s*\{[^}]*width:\s*max-content/);
    // width:100% from the shared input rule would expand the select past
    // its flex base size and push the user chip out of the header.
    assert.match(css, /#workspaceSelect\s*\{[^}]*width:\s*auto/);
    // .btn.icon buttons must not inherit the 18px SVG .icon size.
    assert.match(css, /\.btn\.icon\s*\{[^}]*width:\s*34px/);
  });

  it("long endpoint/command strings wrap inside cards", () => {
    assert.match(css, /code\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(css, /\.card-body p,\s*\.card-body li\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(css, /pre\s*\{[^}]*overflow-x:\s*auto/);
  });

  it("narrow screens drop the workspace select from the header row", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 560px)"));
    assert.match(narrow, /#workspaceSelect\s*\{[^}]*display:\s*none/);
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
