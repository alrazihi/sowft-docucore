/**
 * Full-text search (Bulk 6) — AND term search over extracted text,
 * titles and persisted form fields with locale-insensitive folding,
 * highlighted snippets, lang/date/template/docType filters,
 * pagination, and saved searches (create/list/run/delete).
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-search-test-${process.pid}.json`);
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

const search = require("../src/modules/document-repository/full-text-search");
const { app, getScheduler } = require("../app");
const { repository } = require("../src/modules/document-repository/http-adapter");

const adminHeaders = { "x-api-key": "test-admin-key" };

let server;
let base;
let docA;
let docB;
let docC;

const DOCS = [
  {
    id: "d1", title: "Facture ACME", docType: "ocr-pdf", status: "indexed",
    createdAt: "2026-03-12T10:00:00.000Z",
    extractedText: "Facture n° INV-001 fournie par ACME pour un total de 1 190,00 DA. Echeance le 12/04/2026.",
    metadata: { lang: "fra", template: "Facture DZ", extractedFields: { ref: "ACME-REF-7" } },
  },
  {
    id: "d2", title: "Reçu café", docType: "ocr-image", status: "indexed",
    createdAt: "2026-04-01T10:00:00.000Z",
    extractedText: "Reçu de paiement café facture 500,00 DA merci beaucoup.",
    metadata: { lang: "fra" },
  },
  {
    id: "d3", title: "Deleted facture", docType: "ocr-pdf", status: "deleted",
    createdAt: "2026-03-01T10:00:00.000Z",
    extractedText: "Facture supprimee ACME",
    metadata: { lang: "fra" },
  },
  {
    id: "d4", title: "فاتورة", docType: "ocr-image", status: "indexed",
    createdAt: "2026-05-01T10:00:00.000Z",
    extractedText: "هذه فاتورة\u064C مهمة بمبلغ 1000 دج",
    metadata: { lang: "ara" },
  },
];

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

async function reqJson(method, pathname, body, headers = {}) {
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

async function seedDoc(data) {
  if (!repository.getTenant("default")) {
    await repository.createTenant({ id: "default", name: "Default" });
  }
  return repository.registerDocument({
    tenantId: "default",
    title: data.title,
    docType: data.docType || "document",
    extractedText: data.extractedText || null,
    metadata: data.metadata || {},
    createdBy: "bulk6-test",
  });
}

describe("full-text-search unit", () => {
  it("tokenizeQuery folds, splits and dedupes terms", () => {
    assert.deepStrictEqual(search.tokenizeQuery("Facture  FACTURE café"), ["facture", "cafe"]);
    assert.deepStrictEqual(search.tokenizeQuery("   "), []);
  });

  it("matches with AND semantics, excludes deleted, folds accents and Arabic diacritics", () => {
    const both = search.searchDocuments(DOCS, { query: "facture acme" });
    assert.strictEqual(both.total, 1);
    assert.strictEqual(both.results[0].documentId, "d1");
    assert.strictEqual(search.searchDocuments(DOCS, { query: "facture missingterm" }).total, 0);

    const cafe = search.searchDocuments(DOCS, { query: "cafe" });
    assert.deepStrictEqual(cafe.results.map((r) => r.documentId), ["d2"]);

    const arabic = search.searchDocuments(DOCS, { query: "فاتورة" });
    assert.deepStrictEqual(arabic.results.map((r) => r.documentId), ["d4"]);

    const deleted = search.searchDocuments(DOCS, { query: "supprimee" });
    assert.strictEqual(deleted.total, 0);
  });

  it("searches persisted extractedFields values and falls back to them for snippets", () => {
    const res = search.searchDocuments(DOCS, { query: "ACME-REF-7" });
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.results[0].documentId, "d1");
    // The folded term is "acmere7" (punctuation removed); snippet comes from body text.
    assert.ok(res.results[0].snippet.text.length > 0);
  });

  it("ranks title hits above body-only hits", () => {
    const res = search.searchDocuments(DOCS, { query: "facture" });
    assert.strictEqual(res.results[0].documentId, "d1");
    const d1 = res.results.find((r) => r.documentId === "d1");
    const d2 = res.results.find((r) => r.documentId === "d2");
    assert.ok(d1.score > d2.score, `d1=${d1.score} d2=${d2.score}`);
    assert.ok(d1.matchedTerms.includes("facture"));
  });

  it("applies lang, docType, template and date filters", () => {
    assert.strictEqual(search.searchDocuments(DOCS, { query: "facture", filters: { lang: "ara" } }).total, 0);
    assert.deepStrictEqual(
      search.searchDocuments(DOCS, { query: "facture", filters: { docType: "ocr-image" } }).results.map((r) => r.documentId),
      ["d2"]
    );
    assert.deepStrictEqual(
      search.searchDocuments(DOCS, { query: "facture", filters: { template: "Facture DZ" } }).results.map((r) => r.documentId),
      ["d1"]
    );
    assert.deepStrictEqual(
      search.searchDocuments(DOCS, { query: "facture", filters: { dateFrom: "2026-04-01" } }).results.map((r) => r.documentId),
      ["d2"]
    );
    assert.deepStrictEqual(
      search.searchDocuments(DOCS, { query: "facture", filters: { dateTo: "31/03/2026" } }).results.map((r) => r.documentId),
      ["d1"]
    );
    assert.throws(
      () => search.searchDocuments(DOCS, { query: "facture", filters: { dateFrom: "garbage" } }),
      (err) => err.status === 400
    );
  });

  it("paginates with clamped limit/offset", () => {
    const page1 = search.searchDocuments(DOCS, { query: "facture", limit: 1, offset: 0 });
    assert.strictEqual(page1.total, 2);
    assert.strictEqual(page1.results.length, 1);
    const page2 = search.searchDocuments(DOCS, { query: "facture", limit: 1, offset: 1 });
    assert.strictEqual(page2.results.length, 1);
    assert.notStrictEqual(page2.results[0].documentId, page1.results[0].documentId);
    assert.strictEqual(search.searchDocuments(DOCS, { query: "facture", limit: 500 }).limit, 100);
    assert.strictEqual(search.searchDocuments(DOCS, { query: "facture", offset: -3 }).offset, 0);
  });

  it("buildSnippet returns offsets that slice the matched word, with ellipses", () => {
    const text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima";
    const snippet = search.buildSnippet(text, ["echo"], 2);
    assert.ok(snippet.text.startsWith("…"), snippet.text);
    assert.ok(snippet.text.endsWith("…"), snippet.text);
    assert.strictEqual(snippet.matches.length, 1);
    const m = snippet.matches[0];
    assert.strictEqual(snippet.text.slice(m.start, m.end), "echo");
    assert.strictEqual(m.term, "echo");

    const noMatch = search.buildSnippet(text, ["zzzzz"], 2);
    assert.deepStrictEqual(noMatch, { text: "", matches: [] });
  });

  it("rejects empty queries with status 400", () => {
    assert.throws(() => search.searchDocuments(DOCS, { query: "   " }), (err) => err.status === 400);
    assert.throws(() => search.searchDocuments(DOCS, {}), (err) => err.status === 400);
  });
});

describe("saved search store (unit)", () => {
  it("creates, lists, gets, removes and validates saved searches", () => {
    const store = search.createSavedSearchStore();
    const saved = store.create({ name: " Factures ACME ", query: "facture acme", filters: { lang: "fra", junk: "x", docType: "ocr-pdf" } });
    assert.match(saved.id, /^ss_\d+$/);
    assert.strictEqual(saved.name, "Factures ACME");
    assert.deepStrictEqual(saved.filters, { lang: "fra", docType: "ocr-pdf" });
    assert.strictEqual(store.get(saved.id).query, "facture acme");
    assert.strictEqual(store.list().length, 1);
    assert.strictEqual(store.remove(saved.id), true);
    assert.strictEqual(store.remove(saved.id), false);
    assert.strictEqual(store.get(saved.id), null);

    assert.throws(() => store.create({ query: "x" }), (err) => err.status === 400);
    assert.throws(() => store.create({ name: "n" }), (err) => err.status === 400);
    assert.throws(() => store.create({ name: "n", query: "x", filters: { dateFrom: "garbage" } }), (err) => err.status === 400);
    assert.throws(() => store.create({ name: "n", query: "x", filters: { lang: 5 } }), (err) => err.status === 400);
  });
});

describe("HTTP search + saved searches", () => {
  before(async () => {
    docA = await seedDoc({
      title: "Facture Bulk6 Alpha",
      extractedText: "Body with zebraquokka and invoice totals for the alpha client.",
      docType: "ocr-pdf",
      metadata: { lang: "fra", template: "Bulk6 Template", templateKey: "bulk6_key", extractedFields: { ref: "BULK6REF" } },
    });
    docB = await seedDoc({
      title: "Receipt",
      extractedText: "A zebraquokka receipt in english.",
      docType: "ocr-image",
      metadata: { lang: "eng" },
    });
    docC = await seedDoc({
      title: "Deleted zebraquokka",
      extractedText: "zebraquokka deleted body",
      docType: "ocr-pdf",
      metadata: { lang: "fra" },
    });
    await repository.delete("default", docC.id, "bulk6-test");
  });

  it("GET /api/v1/search finds seeded docs, excludes deleted, returns snippets", async () => {
    const res = await reqJson("GET", "/api/v1/search?q=zebraquokka", undefined, adminHeaders);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.total, 2);
    const ids = res.body.results.map((r) => r.documentId);
    assert.ok(ids.includes(docA.id) && ids.includes(docB.id), JSON.stringify(ids));
    assert.ok(!ids.includes(docC.id));
    const first = res.body.results[0];
    assert.ok(first.snippet.text.length > 0);
    assert.ok(first.snippet.matches.length >= 1);
    const m = first.snippet.matches[0];
    assert.strictEqual(first.snippet.text.slice(m.start, m.end).toLowerCase(), "zebraquokka");
  });

  it("filters by lang, docType and template (name or key); searches extractedFields", async () => {
    const fra = await reqJson("GET", "/api/v1/search?q=zebraquokka&lang=fra", undefined, adminHeaders);
    assert.deepStrictEqual(fra.body.results.map((r) => r.documentId), [docA.id]);

    const byType = await reqJson("GET", "/api/v1/search?q=zebraquokka&docType=ocr-image", undefined, adminHeaders);
    assert.deepStrictEqual(byType.body.results.map((r) => r.documentId), [docB.id]);

    const byKey = await reqJson("GET", "/api/v1/search?q=zebraquokka&template=bulk6_key", undefined, adminHeaders);
    assert.deepStrictEqual(byKey.body.results.map((r) => r.documentId), [docA.id]);

    const byName = await reqJson("GET", `/api/v1/search?q=zebraquokka&template=${encodeURIComponent("Bulk6 Template")}`, undefined, adminHeaders);
    assert.deepStrictEqual(byName.body.results.map((r) => r.documentId), [docA.id]);

    const ref = await reqJson("GET", "/api/v1/search?q=BULK6REF", undefined, adminHeaders);
    assert.deepStrictEqual(ref.body.results.map((r) => r.documentId), [docA.id]);
  });

  it("paginates and validates parameters", async () => {
    const page = await reqJson("GET", "/api/v1/search?q=zebraquokka&limit=1&offset=1", undefined, adminHeaders);
    assert.strictEqual(page.body.total, 2);
    assert.strictEqual(page.body.results.length, 1);

    const noQ = await reqJson("GET", "/api/v1/search", undefined, adminHeaders);
    assert.strictEqual(noQ.status, 400);

    const badDate = await reqJson("GET", "/api/v1/search?q=zebraquokka&dateFrom=garbage", undefined, adminHeaders);
    assert.strictEqual(badDate.status, 400);

    const unknownTenant = await reqJson("GET", "/api/v1/search?q=zebraquokka&tenantId=nope", undefined, adminHeaders);
    assert.strictEqual(unknownTenant.status, 200);
    assert.strictEqual(unknownTenant.body.total, 0);
  });

  it("saved searches: create, list, run with filters, delete", async () => {
    const created = await reqJson("POST", "/api/v1/search/saved", {
      name: "ZebraQuokka FR",
      query: "zebraquokka",
      filters: { lang: "fra" },
    }, adminHeaders);
    assert.strictEqual(created.status, 201, created.text);
    const saved = created.body.savedSearch;
    assert.match(saved.id, /^ss_\d+$/);

    const list = await reqJson("GET", "/api/v1/search/saved", undefined, adminHeaders);
    assert.strictEqual(list.status, 200);
    assert.ok(list.body.savedSearches.some((s) => s.id === saved.id));

    const run = await reqJson("POST", `/api/v1/search/saved/${saved.id}/run`, {}, adminHeaders);
    assert.strictEqual(run.status, 200, run.text);
    assert.strictEqual(run.body.savedSearch.id, saved.id);
    assert.strictEqual(run.body.total, 1);
    assert.strictEqual(run.body.results[0].documentId, docA.id);

    const invalid = await reqJson("POST", "/api/v1/search/saved", { query: "x" }, adminHeaders);
    assert.strictEqual(invalid.status, 400);

    const del = await fetch(`${base}/api/v1/search/saved/${saved.id}`, { method: "DELETE", headers: adminHeaders });
    assert.strictEqual(del.status, 204);
    const runAgain = await reqJson("POST", `/api/v1/search/saved/${saved.id}/run`, {}, adminHeaders);
    assert.strictEqual(runAgain.status, 404);
    const delAgain = await fetch(`${base}/api/v1/search/saved/${saved.id}`, { method: "DELETE", headers: adminHeaders });
    assert.strictEqual(delAgain.status, 404);
  });
});
