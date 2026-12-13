/**
 * UI auth/modern-shell tests — static checks that the login/register
 * screen exists, NAV items carry inline SVG icons from the sprite,
 * the header shows a user chip with sign-out, the router guards
 * signed-out visitors, and no inline handlers sneak in (CSP).
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(root, "public/ui/index.html"), "utf8");
const appJs = fs.readFileSync(path.join(root, "public/ui/js/app.js"), "utf8");
const loginJs = fs.readFileSync(path.join(root, "public/ui/js/screens/login.js"), "utf8");
const storeJs = fs.readFileSync(path.join(root, "public/ui/js/store.js"), "utf8");
const css = fs.readFileSync(path.join(root, "public/ui/css/design-system.css"), "utf8");

const NAV_ICONS = [
  "i-grid", "i-inbox", "i-scan", "i-layers", "i-file", "i-flow", "i-shield",
  "i-tag", "i-globe", "i-chart", "i-zap", "i-users", "i-settings",
];

describe("modern shell: icons", () => {
  it("defines every NAV icon in the inline SVG sprite", () => {
    for (const icon of NAV_ICONS) {
      assert.ok(indexHtml.includes(`id="${icon}"`), `sprite missing #${icon}`);
      assert.ok(appJs.includes(`icon: "${icon}"`), `NAV missing ${icon}`);
    }
    assert.ok(appJs.includes('<svg class="icon nav-icon"'), "NAV renders svg icons");
    assert.ok(appJs.includes("<use href="), "NAV uses sprite <use>");
  });

  it("header buttons and brand use sprite icons", () => {
    for (const icon of ["i-moon", "i-help", "i-chevron", "i-logout"]) {
      assert.ok(indexHtml.includes(`#${icon}`), `missing ${icon} usage in index.html`);
    }
    assert.ok(indexHtml.includes('id="userAvatar"'), "user avatar missing");
    assert.ok(indexHtml.includes('id="userName"'), "user name chip missing");
    assert.ok(indexHtml.includes('id="logoutBtn"'), "logout item missing");
    assert.ok(indexHtml.includes('id="i-scan"'), "brand scan icon missing");
  });

  it("modern theme tokens and auth styles are present", () => {
    assert.ok(css.includes("--grad-accent"), "gradient accent token missing");
    assert.ok(css.includes(".auth-card"), "auth card styles missing");
    assert.ok(css.includes(".user-chip"), "user chip styles missing");
    assert.ok(css.includes(".seed-chip"), "seed chip styles missing");
    assert.ok(css.includes("body.auth-route"), "auth-route shell hiding missing");
    assert.ok(css.includes(".icon {"), "icon base class missing");
  });
});

describe("login/register screen", () => {
  it("registers SCREENS['login'] with load/render/state", () => {
    require(path.join(root, "public/ui/js/store.js"));
    delete require.cache[require.resolve(path.join(root, "public/ui/js/screens/login.js"))];
    global.SCREENS = {};
    require(path.join(root, "public/ui/js/screens/login.js"));
    assert.strictEqual(typeof global.SCREENS["login"], "object");
    assert.strictEqual(typeof global.SCREENS["login"].load, "function");
    assert.strictEqual(typeof global.SCREENS["login"].render, "function");
    assert.strictEqual(typeof global.SCREENS["login"].state, "object");
  });

  it("calls the real auth endpoints and stores the session", () => {
    assert.ok(loginJs.includes("/auth/login"), "must post to /auth/login");
    assert.ok(loginJs.includes("/auth/register"), "must post to /auth/register");
    assert.ok(loginJs.includes("/auth/config"), "must load seed config");
    assert.ok(loginJs.includes("setSession"), "must persist the session");
    assert.ok(loginJs.includes("setApiKey"), "must adopt the per-user apiKey");
    assert.ok(loginJs.includes("sowftDevBypass"), "dev-key bypass option missing");
  });

  it("store persists the session in localStorage", () => {
    assert.ok(storeJs.includes("sowftSession"), "session storage key missing");
    assert.ok(storeJs.includes("getSession") && storeJs.includes("setSession") && storeJs.includes("clearSession"));
  });

  it("router guards signed-out visitors and routes login", () => {
    assert.ok(appJs.includes('baseId !== "login" && !session && !devBypass'), "guard missing");
    assert.ok(appJs.includes('location.hash = "#/login"'), "guard redirect missing");
    assert.ok(appJs.includes("refreshUserChip"), "user chip refresh missing");
    assert.ok(appJs.includes("/auth/logout"), "logout call missing");
  });

  it("uses CSP-safe bindings (no inline handlers)", () => {
    assert.ok(!loginJs.includes("onclick="), "inline onclick violates CSP script-src-attr");
    assert.ok(!indexHtml.includes("onclick="), "index.html must not use inline handlers");
    assert.ok(loginJs.includes("addEventListener"), "expected addEventListener bindings");
  });

  it("loads login.js before app.js in index.html", () => {
    const loginAt = indexHtml.indexOf("js/screens/login.js");
    const appAt = indexHtml.indexOf("js/app.js");
    assert.ok(loginAt > 0 && appAt > loginAt, "login.js must load before app.js");
  });
});
