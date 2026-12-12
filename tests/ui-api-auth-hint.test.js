/**
 * UI API client auth-hint tests — a 401 "Authentication required" from
 * /api/v1/* (no API key set in this browser) must surface an actionable
 * message pointing at the header API Key button / Users & Permissions
 * screen, instead of the raw backend error alone. Other errors pass
 * through unchanged, and a saved key is still sent as x-api-key.
 */
const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const realFetch = global.fetch;
let lastInit = null;
let nextResponse = null;

global.fetch = async (url, init) => {
  if (init) lastInit = init;
  return nextResponse;
};

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

require("../public/ui/js/api.js");
const API = global.API;

describe("UI API client authentication errors", () => {
  after(() => {
    global.fetch = realFetch;
    API.setApiKey(null);
  });

  it("401 Authentication required gains API Key guidance", async () => {
    API.setApiKey(null);
    nextResponse = jsonResponse(401, {
      error: "Authentication required — provide API key or Bearer token",
    });
    await assert.rejects(API.get("/api/v1/documents"), (err) => {
      assert.strictEqual(err.status, 401);
      assert.match(err.message, /Authentication required/);
      assert.match(err.message, /API Key in the header/);
      assert.match(err.message, /Users & Permissions/);
      return true;
    });
    assert.strictEqual(lastInit.headers["x-api-key"], undefined);
  });

  it("non-auth errors pass through unchanged", async () => {
    nextResponse = jsonResponse(500, { error: "OCR processing failed" });
    await assert.rejects(API.get("/api/v1/documents"), (err) => {
      assert.strictEqual(err.status, 500);
      assert.strictEqual(err.message, "OCR processing failed");
      return true;
    });
  });

  it("a saved API key is sent as x-api-key", async () => {
    API.setApiKey("local-dev-key");
    nextResponse = jsonResponse(200, { items: [] });
    const body = await API.get("/api/v1/documents?size=1");
    assert.deepStrictEqual(body, { items: [] });
    assert.strictEqual(lastInit.headers["x-api-key"], "local-dev-key");
  });

  it("401 with no key recovers via dev-seed and retries once with the key", async () => {
    API.setApiKey(null);
    let retried = false;
    const prevFetch = global.fetch;
    global.fetch = async (url, init) => {
      if (String(url).includes("dev-seed")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/javascript" },
          text: async () => 'try{localStorage.setItem("sowftApiKey","local-dev-key")}catch(e){}',
          json: async () => ({}),
        };
      }
      lastInit = init;
      if (!retried) {
        retried = true;
        return jsonResponse(401, { error: "Authentication required — provide API key or Bearer token" });
      }
      return jsonResponse(200, { items: ["doc-1"] });
    };
    try {
      const body = await API.get("/api/v1/documents");
      assert.deepStrictEqual(body, { items: ["doc-1"] });
      assert.strictEqual(lastInit.headers["x-api-key"], "local-dev-key");
    } finally {
      global.fetch = prevFetch;
    }
  });
});

describe("No inline event handlers in screens (CSP script-src-attr 'none')", () => {
  it("documents/verification screens bind via addEventListener only", () => {
    for (const rel of ["screens/documents.js", "screens/verification.js"]) {
      const src = fs.readFileSync(path.join(__dirname, "../public/ui/js", rel), "utf8");
      assert.doesNotMatch(src, /on(click|change|input|submit)=/, rel);
      assert.doesNotMatch(src, /href="javascript:/, rel);
    }
  });
});
