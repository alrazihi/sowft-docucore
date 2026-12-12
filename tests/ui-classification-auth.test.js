/**
 * Classification auth-recovery tests — when GET /api/v1/documents returns
 * 401 (no API key in this browser), the error banner must offer an inline
 * key field whose Save applies the key (trimmed) and retries the load.
 * Regression history: the only guidance pointed at the header button,
 * which used prompt() — blocked in embedded browsers, leaving the
 * screen permanently stuck on the raw 401.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const calls = { get: 0 };
let savedKey = null;
let shouldFail = true;

const listeners = {};
const inputEl = {
  value: "",
  addEventListener(type, fn) { listeners["input:" + type] = fn; },
};
const saveBtnEl = {
  addEventListener(type, fn) { listeners["btn:" + type] = fn; },
};
const rootEl = {
  innerHTML: "",
  querySelector(sel) {
    if (sel === "#clsApiKeyInput") return inputEl;
    if (sel === "#clsSaveKeyBtn") return saveBtnEl;
    return null;
  },
};

global.document = { getElementById: () => rootEl };
global.API = {
  get: async () => {
    calls.get++;
    if (shouldFail) throw new Error("Authentication required — provide API key or Bearer token");
    return { items: [] };
  },
  setApiKey: (k) => { savedKey = k; shouldFail = false; },
};

require("../public/ui/js/screens/classification.js");

describe("Classification screen auth recovery", () => {
  it("401 banner offers an inline key field; saving retries the load", async () => {
    await global.SCREENS.classification.load();
    assert.match(rootEl.innerHTML, /Failed to load documents/);
    assert.match(rootEl.innerHTML, /clsApiKeyInput/);
    assert.match(rootEl.innerHTML, /clsSaveKeyBtn/);

    inputEl.value = "  local-dev-key ";
    assert.strictEqual(typeof listeners["btn:click"], "function");
    listeners["btn:click"]();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.strictEqual(savedKey, "local-dev-key");
    assert.strictEqual(calls.get, 2, "load retried after saving the key");
    assert.match(rootEl.innerHTML, /Document Classification/);
  });

  it("header API key entry is an inline form, not prompt()", () => {
    const appJs = fs.readFileSync(path.join(__dirname, "../public/ui/js/app.js"), "utf8");
    assert.doesNotMatch(appJs, /prompt\(/);
    const indexHtml = fs.readFileSync(path.join(__dirname, "../public/ui/index.html"), "utf8");
    assert.match(indexHtml, /id="apiKeyInput"/);
    assert.match(indexHtml, /id="apiKeySaveBtn"/);
  });
});
