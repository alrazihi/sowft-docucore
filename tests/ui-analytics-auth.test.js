/**
 * Analytics auth-recovery tests — when both stats endpoints return 401
 * (no API key in this browser), the banner must offer an inline key
 * field whose Save applies the key (trimmed) and retries the load.
 * Same pattern as ui-classification-auth.test.js.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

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
    if (sel === "#anaApiKeyInput") return inputEl;
    if (sel === "#anaSaveKeyBtn") return saveBtnEl;
    return null;
  },
};

global.document = { getElementById: () => rootEl };
global.API = {
  get: async (path) => {
    calls.get++;
    if (shouldFail) throw new Error("Authentication required — provide API key or Bearer token");
    if (path.includes("documents/stats")) {
      return { totalDocuments: 3, statusCounts: { registered: 3 }, activeLegalHolds: 0, totalStorageBackend: "local" };
    }
    return { total: 1, byState: { pending: 1 }, pending: 1, inProgress: 0, approved: 0, rejected: 0, completed: 0 };
  },
  setApiKey: (k) => { savedKey = k; shouldFail = false; },
};

require("../public/ui/js/screens/analytics.js");

describe("Analytics screen auth recovery", () => {
  it("401 banner offers an inline key field; saving retries the load", async () => {
    await global.SCREENS.analytics.load();
    assert.match(rootEl.innerHTML, /Analytics unavailable/);
    assert.match(rootEl.innerHTML, /anaApiKeyInput/);
    assert.match(rootEl.innerHTML, /anaSaveKeyBtn/);

    inputEl.value = "  local-dev-key ";
    assert.strictEqual(typeof listeners["btn:click"], "function");
    listeners["btn:click"]();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.strictEqual(savedKey, "local-dev-key");
    assert.strictEqual(calls.get, 4, "both stats endpoints retried after saving the key");
    assert.match(rootEl.innerHTML, /Total documents/);
  });
});
