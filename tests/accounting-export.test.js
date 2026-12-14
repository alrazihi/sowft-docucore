/**
 * Accounting export (Bulk 5) — CSV/XML/XLSX rendering of extracted
 * form fields through a column profile (explicit or derived from a
 * form template), exposed at POST /api/v1/accounting-export and as
 * GET (registered form-extract documents of a template, whose values
 * are persisted in metadata.extractedFields).
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpUsers = path.join(os.tmpdir(), `docucore-accounting-test-${process.pid}.json`);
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
const sharp = require("sharp");
const JSZip = require("jszip");

const accounting = require("../src/modules/ocr-processing/accounting-export");
const { app, getScheduler } = require("../app");

const adminHeaders = { "x-api-key": "test-admin-key" };

let server;
let base;
let templateId;

const PROFILE = {
  sheetName: "Factures",
  columns: [
    { key: "invoice_ref", header: "Référence" },
    { key: "total_ttc", header: "Total TTC", format: "number" },
    { key: "issue_date", header: "Date", format: "iso-date" },
    { key: "note" },
  ],
};
const DOCUMENTS = [
  { values: { invoice_ref: "INV-1", total_ttc: "1 190,00", issue_date: "12/03/2026", note: 'paid; "ok" & <done>' } },
  { fields: [{ name: "invoice_ref", value: "INV-2" }, { name: "total_ttc", value: "500.00" }] },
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
  return { status: res.status, headers: res.headers, body: json, text };
}

describe("accounting-export profile validation (unit)", () => {
  it("fills defaults (delimiter, sheet/root/row names, header from key)", () => {
    const p = accounting.validateProfile({ columns: [{ key: " total " }] });
    assert.strictEqual(p.columns[0].key, "total");
    assert.strictEqual(p.columns[0].header, "total");
    assert.strictEqual(p.columns[0].format, "text");
    assert.strictEqual(p.delimiter, ";");
    assert.strictEqual(p.sheetName, "Export");
    assert.strictEqual(p.rootName, "accountingExport");
    assert.strictEqual(p.rowName, "entry");
  });
  it("rejects malformed profiles with status 400", () => {
    const bad = [
      null,
      {},
      { columns: [] },
      { columns: [{ header: "x" }] },
      { columns: [{ key: "a" }, { key: "a" }] },
      { columns: [{ key: "a", format: "bogus" }] },
      { columns: [{ key: "a" }], delimiter: ";;" },
    ];
    for (const profile of bad) {
      assert.throws(() => accounting.validateProfile(profile), (err) => err.status === 400, JSON.stringify(profile));
    }
  });
  it("defaultProfileFromTemplate uses labels as headers and date validation as iso-date", () => {
    const p = accounting.defaultProfileFromTemplate({
      name: "Facture DZ",
      fields: [
        { name: "date", label: "Date", validation: "date_dz" },
        { name: "total", label: "Total" },
      ],
    });
    assert.deepStrictEqual(p.columns, [
      { key: "date", header: "Date", format: "iso-date" },
      { key: "total", header: "Total", format: "text" },
    ]);
    assert.strictEqual(p.sheetName, "Facture DZ");
  });
});

describe("accounting-export rendering (unit)", () => {
  it("buildExportRows formats number and iso-date columns across document shapes", () => {
    const table = accounting.buildExportRows(DOCUMENTS, PROFILE);
    assert.deepStrictEqual(table.headers, ["Référence", "Total TTC", "Date", "note"]);
    assert.strictEqual(table.rows[0][1].value, "1190.00");
    assert.strictEqual(table.rows[0][1].numeric, true);
    assert.strictEqual(table.rows[0][2].value, "2026-03-12");
    assert.strictEqual(table.rows[1][2].value, "");
    assert.strictEqual(table.rows[1][3].value, "");
    assert.throws(() => accounting.buildExportRows([], PROFILE), /non-empty/);
  });

  it("toCsv emits BOM, CRLF and quoting for delimiter/quote content", () => {
    const table = accounting.buildExportRows(DOCUMENTS, PROFILE);
    const csv = accounting.toCsv(table);
    assert.ok(csv.startsWith("\uFEFF"));
    assert.ok(csv.includes("\r\n"));
    assert.ok(csv.includes("INV-1;1190.00;2026-03-12;"), JSON.stringify(csv));
    assert.ok(csv.includes('"paid; ""ok"" & <done>"'), JSON.stringify(csv));
    const comma = accounting.toCsv(accounting.buildExportRows([{ fields: { a: "x,y" } }], { columns: [{ key: "a" }] }), { delimiter: "," });
    assert.ok(comma.includes('"x,y"'), JSON.stringify(comma));
  });

  it("toXml escapes content, sanitises and dedupes tags, self-closes empties", () => {
    const table = accounting.buildExportRows(DOCUMENTS, PROFILE);
    const xml = accounting.toXml(table);
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xml.includes("<total_ttc>1190.00</total_ttc>"));
    assert.ok(xml.includes("paid; &quot;ok&quot; &amp; &lt;done&gt;"));
    assert.ok(xml.includes("<issue_date/>"));

    const odd = accounting.buildExportRows(
      [{ values: { "a b": "1", a_b: "2" } }],
      { columns: [{ key: "a b" }, { key: "a_b" }] }
    );
    const oddXml = accounting.toXml(odd);
    assert.ok(oddXml.includes("<a_b>1</a_b>"), oddXml);
    assert.ok(oddXml.includes("<a_b_2>2</a_b_2>"), oddXml);
  });

  it("toXlsx produces a readable workbook with numeric cells and sheet name", async () => {
    const table = accounting.buildExportRows(DOCUMENTS, { ...PROFILE, sheetName: "Factures: 2026" });
    const buffer = await accounting.toXlsx(table, { sheetName: "Factures: 2026" });
    assert.strictEqual(buffer[0], 0x50);
    assert.strictEqual(buffer[1], 0x4b);
    const zip = await JSZip.loadAsync(buffer);
    assert.ok(zip.files["xl/worksheets/sheet1.xml"], Object.keys(zip.files).join(","));
    const sheet = await zip.files["xl/worksheets/sheet1.xml"].async("string");
    assert.ok(sheet.includes("Référence"));
    assert.ok(sheet.includes("<v>1190.00</v>"), sheet);
    assert.ok(sheet.includes('t="inlineStr"'));
    const workbook = await zip.files["xl/workbook.xml"].async("string");
    assert.ok(workbook.includes('name="Factures 2026"'), workbook);
  });

  it("exportDocuments dispatches by format and rejects unsupported formats", async () => {
    const csv = await accounting.exportDocuments({ documents: DOCUMENTS, profile: PROFILE, format: "csv" });
    assert.strictEqual(csv.extension, "csv");
    assert.match(csv.contentType, /text\/csv/);
    assert.strictEqual(csv.rowCount, 2);
    assert.strictEqual(csv.columnCount, 4);
    const xml = await accounting.exportDocuments({ documents: DOCUMENTS, profile: PROFILE, format: "XML" });
    assert.match(xml.contentType, /application\/xml/);
    await assert.rejects(
      () => accounting.exportDocuments({ documents: DOCUMENTS, profile: PROFILE, format: "pdf" }),
      (err) => err.status === 400
    );
  });

  it("fileNameFor sanitises and appends the extension", () => {
    assert.strictEqual(accounting.fileNameFor("my export", "csv"), "my_export.csv");
    assert.strictEqual(accounting.fileNameFor("a/b\\c:d", "xlsx"), "a_b_c_d.xlsx");
    assert.strictEqual(accounting.fileNameFor("done.csv", "csv"), "done.csv");
    assert.strictEqual(accounting.fileNameFor("", "xml"), "accounting-export.xml");
  });
});

describe("HTTP POST /api/v1/accounting-export", () => {
  it("renders CSV with download headers and row count", async () => {
    const res = await fetch(base + "/api/v1/accounting-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders },
      body: JSON.stringify({ format: "csv", profile: PROFILE, documents: DOCUMENTS, filename: "factures 2026" }),
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/csv/);
    assert.strictEqual(res.headers.get("content-disposition"), 'attachment; filename="factures_2026.csv"');
    assert.strictEqual(res.headers.get("x-export-rows"), "2");
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM present");
    const text = bytes.toString("utf8");
    assert.ok(text.includes("INV-1;1190.00;2026-03-12;"), text);
  });

  it("renders XML and XLSX downloads", async () => {
    const xmlRes = await fetch(base + "/api/v1/accounting-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders },
      body: JSON.stringify({ format: "xml", profile: PROFILE, documents: DOCUMENTS }),
    });
    assert.strictEqual(xmlRes.status, 200);
    assert.match(xmlRes.headers.get("content-type"), /application\/xml/);
    assert.ok((await xmlRes.text()).includes("<accountingExport>"));

    const xlsxRes = await fetch(base + "/api/v1/accounting-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders },
      body: JSON.stringify({ format: "xlsx", profile: PROFILE, documents: DOCUMENTS }),
    });
    assert.strictEqual(xlsxRes.status, 200);
    assert.match(xlsxRes.headers.get("content-type"), /spreadsheetml/);
    const bytes = Buffer.from(await xlsxRes.arrayBuffer());
    assert.strictEqual(bytes[0], 0x50);
    const zip = await JSZip.loadAsync(bytes);
    assert.ok(zip.files["xl/worksheets/sheet1.xml"]);
  });

  it("derives the profile from a templateId when none is supplied", async () => {
    const created = await reqJson("POST", "/api/v1/form-templates", {
      name: "bulk5 export template",
      fields: [
        { name: "ref", label: "Référence", box: { x: 0, y: 0, width: 1, height: 0.5 } },
        { name: "total", label: "Total", box: { x: 0, y: 0.5, width: 1, height: 0.5 } },
      ],
    }, adminHeaders);
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    templateId = created.body.template.id;

    const res = await fetch(base + "/api/v1/accounting-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders },
      body: JSON.stringify({ format: "csv", templateId, documents: [{ values: { ref: "INV-9", total: "42.50" } }] }),
    });
    assert.strictEqual(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("Référence;Total"), text);
    assert.ok(text.includes("INV-9;42.50"), text);
  });

  it("validates input: profile/template required, unknown template, bad format, empty documents", async () => {
    const noProfile = await reqJson("POST", "/api/v1/accounting-export", { documents: DOCUMENTS }, adminHeaders);
    assert.strictEqual(noProfile.status, 400);
    const unknownTemplate = await reqJson("POST", "/api/v1/accounting-export", { templateId: "ft_999999", documents: DOCUMENTS }, adminHeaders);
    assert.strictEqual(unknownTemplate.status, 404);
    const badFormat = await reqJson("POST", "/api/v1/accounting-export", { format: "pdf", profile: PROFILE, documents: DOCUMENTS }, adminHeaders);
    assert.strictEqual(badFormat.status, 400);
    const emptyDocs = await reqJson("POST", "/api/v1/accounting-export", { format: "csv", profile: PROFILE, documents: [] }, adminHeaders);
    assert.strictEqual(emptyDocs.status, 400);
  });
});

describe("HTTP GET /api/v1/accounting-export (registered form-extract documents)", () => {
  it("exports values persisted by a form-extract run, through the template profile", { timeout: 300000 }, async () => {
    const created = await reqJson("POST", "/api/v1/form-templates", {
      name: "bulk5 get template",
      fields: [
        { name: "total_ht", label: "Total HT", box: { x: 0, y: 0, width: 1, height: 0.34 } },
        { name: "tva", label: "TVA", box: { x: 0, y: 0.34, width: 1, height: 0.33 } },
        { name: "total_ttc", label: "Total TTC", box: { x: 0, y: 0.67, width: 1, height: 0.33 } },
      ],
    }, adminHeaders);
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const getTemplateId = created.body.template.id;

    const lines = ["TOTAL HT 1 000,00 DA", "TVA 190,00 DA", "TOTAL TTC 1 190,00 DA"];
    const text = lines
      .map((l, i) => `<text x="60" y="${150 + i * 170}" font-family="Arial, sans-serif" font-size="84" fill="black">${l}</text>`)
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1700" height="620"><rect width="100%" height="100%" fill="white"/>${text}</svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();

    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "invoice-export.png");
    form.append("templateId", getTemplateId);
    form.append("lang", "eng");
    const extractRes = await fetch(base + "/ocr/form-extract", { method: "POST", headers: adminHeaders, body: form });
    assert.strictEqual(extractRes.status, 200, JSON.stringify(await extractRes.clone().json().catch(() => ({}))));

    const res = await fetch(`${base}/api/v1/accounting-export?templateId=${getTemplateId}&format=csv`, { headers: adminHeaders });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/csv/);
    const body = await res.text();
    assert.ok(body.includes("Total HT;TVA;Total TTC"), body);
    assert.ok(body.includes("1 190,00"), body);
  });

  it("validates the query: templateId required, unknown template, no documents yet", async () => {
    const missing = await fetch(base + "/api/v1/accounting-export", { headers: adminHeaders });
    assert.strictEqual(missing.status, 400);
    const unknown = await fetch(base + "/api/v1/accounting-export?templateId=ft_999999", { headers: adminHeaders });
    assert.strictEqual(unknown.status, 404);

    const created = await reqJson("POST", "/api/v1/form-templates", {
      name: "bulk5 empty template",
      fields: [{ name: "ref", label: "Ref", box: { x: 0, y: 0, width: 1, height: 0.5 } }],
    }, adminHeaders);
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const res = await fetch(`${base}/api/v1/accounting-export?templateId=${created.body.template.id}`, { headers: adminHeaders });
    assert.strictEqual(res.status, 404);
    assert.match((await res.json()).error, /No documents/);
  });
});
