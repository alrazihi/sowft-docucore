/**
 * Accounting export (real-world roadmap Bulk 5).
 *
 * Finance does not consume OCR JSON — results have to land in the
 * accounting package as CSV, XML or XLSX. Given extracted documents
 * ({ values: {field: value} } as returned by POST /ocr/form-extract,
 * an extractFields() `fields` array, or a plain field map) and a
 * column *profile* (which fields, in which order, under which
 * headers, with optional per-column formatting), this module renders
 * a download-ready buffer in the requested format:
 *
 *  - CSV: BOM + `;` delimiter by default (French Excel/Sage-style),
 *    CRLF line endings, RFC-style quoting;
 *  - XML: one element per row, sanitised column tags;
 *  - XLSX: minimal OpenXML workbook generated with the existing
 *    `jszip` dependency (stored entries, inline strings; columns
 *    formatted as `number` become real numeric cells).
 *
 * A profile can be supplied explicitly per export, or derived from a
 * form template (`defaultProfileFromTemplate`): template fields in
 * order, labels as headers, date-validated fields as ISO dates.
 * Scheduling is intentionally external: call the export endpoint
 * from your scheduler of choice — generation itself is stateless.
 *
 * @module modules/ocr-processing/accounting-export
 */
const JSZip = require("jszip");
const { normalizeAmount } = require("../document-repository/duplicates");
const { parseAnyDate } = require("./field-validation");

const FORMATS = {
  csv: { extension: "csv", contentType: "text/csv; charset=utf-8" },
  xml: { extension: "xml", contentType: "application/xml; charset=utf-8" },
  xlsx: {
    extension: "xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
};

const COLUMN_FORMATS = new Set(["text", "number", "iso-date"]);
const MAX_COLUMNS = 100;
const MAX_DOCUMENTS = 10000;
const DEFAULT_DELIMITER = ";";

function exportError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/* ---------------- profile ---------------- */

function sanitizeXmlName(name, fallback) {
  let cleaned = String(name == null ? "" : name).trim().replace(/[^\p{L}\p{N}_.-]+/gu, "_");
  cleaned = cleaned.replace(/^[^A-Za-z_\p{L}]+/u, "");
  return cleaned || fallback;
}

function sanitizeSheetName(name) {
  const cleaned = String(name == null ? "" : name)
    .replace(/[\[\]:*?/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31);
  return cleaned || "Export";
}

/**
 * Validate/normalise an export profile.
 * profile: { columns: [{key, header?, format?}], delimiter?, sheetName?, rootName?, rowName? }
 */
function validateProfile(profile) {
  if (!profile || typeof profile !== "object") {
    throw exportError("profile is required (expected { columns: [{ key, header?, format? }] })");
  }
  const { columns } = profile;
  if (!Array.isArray(columns) || columns.length === 0) {
    throw exportError("profile.columns must be a non-empty array");
  }
  if (columns.length > MAX_COLUMNS) {
    throw exportError(`profile.columns must contain at most ${MAX_COLUMNS} entries`);
  }
  const seen = new Set();
  const validatedColumns = columns.map((col, i) => {
    if (!col || typeof col !== "object") throw exportError(`profile.columns[${i}] must be an object`);
    if (typeof col.key !== "string" || !col.key.trim()) throw exportError(`profile.columns[${i}].key is required`);
    const key = col.key.trim();
    if (seen.has(key)) throw exportError(`Duplicate column key '${key}'`);
    seen.add(key);
    const format = col.format == null || col.format === "" ? "text" : String(col.format);
    if (!COLUMN_FORMATS.has(format)) {
      throw exportError(`profile.columns[${i}].format must be one of: ${[...COLUMN_FORMATS].join(", ")}`);
    }
    return {
      key,
      header: typeof col.header === "string" && col.header.trim() ? col.header.trim() : key,
      format,
    };
  });
  let delimiter = DEFAULT_DELIMITER;
  if (profile.delimiter != null && profile.delimiter !== "") {
    if (typeof profile.delimiter !== "string" || profile.delimiter.length !== 1) {
      throw exportError("profile.delimiter must be a single character");
    }
    delimiter = profile.delimiter;
  }
  return {
    columns: validatedColumns,
    delimiter,
    sheetName: sanitizeSheetName(profile.sheetName),
    rootName: sanitizeXmlName(profile.rootName, "accountingExport"),
    rowName: sanitizeXmlName(profile.rowName, "entry"),
  };
}

/** Default profile from a form template: fields in order, labels as headers. */
function defaultProfileFromTemplate(template) {
  if (!template || !Array.isArray(template.fields)) throw exportError("a form template with fields is required");
  return validateProfile({
    sheetName: template.name,
    columns: template.fields.map((f) => ({
      key: f.name,
      header: f.label || f.name,
      ...(typeof f.validation === "string" && f.validation.startsWith("date") ? { format: "iso-date" } : {}),
    })),
  });
}

/* ---------------- row building ---------------- */

/** Normalise the three accepted document shapes into a field map. */
function documentFieldMap(doc) {
  if (!doc || typeof doc !== "object") return {};
  if (doc.values && typeof doc.values === "object") return doc.values;
  if (Array.isArray(doc.fields)) {
    const map = {};
    for (const f of doc.fields) {
      if (f && typeof f.name === "string") map[f.name] = f.value;
    }
    return map;
  }
  if (doc.fields && typeof doc.fields === "object") return doc.fields;
  return {};
}

function formatCell(rawValue, format) {
  const raw = rawValue == null ? "" : String(rawValue);
  if (format === "number") {
    const normalized = normalizeAmount(raw);
    return { value: normalized || "", numeric: Boolean(normalized) };
  }
  if (format === "iso-date") {
    return { value: parseAnyDate(raw.trim()) || "", numeric: false };
  }
  return { value: raw.trim(), numeric: false };
}

/**
 * Build the export table: headers + one formatted cell row per document.
 * @returns {{headers:string[], rows:{value:string,numeric:boolean}[][], columns:Object[]}}
 */
function buildExportRows(documents, profile) {
  const validated = validateProfile(profile);
  if (!Array.isArray(documents) || documents.length === 0) {
    throw exportError("documents must be a non-empty array");
  }
  if (documents.length > MAX_DOCUMENTS) {
    throw exportError(`documents must contain at most ${MAX_DOCUMENTS} entries`);
  }
  const headers = validated.columns.map((c) => c.header);
  const rows = documents.map((doc) => {
    const fields = documentFieldMap(doc);
    return validated.columns.map((col) => formatCell(fields[col.key], col.format));
  });
  return { headers, rows, columns: validated.columns };
}

/* ---------------- CSV ---------------- */

function csvCell(value, delimiter) {
  const v = String(value == null ? "" : value);
  if (v.includes(delimiter) || v.includes('"') || v.includes("\n") || v.includes("\r")) {
    return `"${v.replace(/"/g, '""')}"`;
  }
  return v;
}

function toCsv(table, { delimiter = DEFAULT_DELIMITER } = {}) {
  const lines = [table.headers.map((h) => csvCell(h, delimiter)).join(delimiter)];
  for (const row of table.rows) {
    lines.push(row.map((cell) => csvCell(cell.value, delimiter)).join(delimiter));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/* ---------------- XML ---------------- */

function escapeXml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function columnTags(columns) {
  const used = new Set();
  return columns.map((col) => {
    let tag = sanitizeXmlName(col.key, "field");
    let counter = 2;
    while (used.has(tag)) {
      tag = `${sanitizeXmlName(col.key, "field")}_${counter}`;
      counter += 1;
    }
    used.add(tag);
    return tag;
  });
}

function toXml(table, { rootName = "accountingExport", rowName = "entry" } = {}) {
  const tags = columnTags(table.columns);
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<${rootName}>`];
  for (const row of table.rows) {
    lines.push(`  <${rowName}>`);
    row.forEach((cell, i) => {
      const tag = tags[i];
      lines.push(cell.value === "" ? `    <${tag}/>` : `    <${tag}>${escapeXml(cell.value)}</${tag}>`);
    });
    lines.push(`  </${rowName}>`);
  }
  lines.push(`</${rootName}>`);
  return `${lines.join("\n")}\n`;
}

/* ---------------- XLSX ---------------- */

function columnLetter(index1Based) {
  let n = index1Based;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function worksheetXml(table) {
  const renderRow = (rowIndex, cells) => {
    const rendered = cells
      .map((cell, i) => {
        if (cell.value === "") return "";
        const ref = `${columnLetter(i + 1)}${rowIndex}`;
        if (cell.numeric) return `<c r="${ref}"><v>${escapeXml(cell.value)}</v></c>`;
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`;
      })
      .join("");
    return `<row r="${rowIndex}">${rendered}</row>`;
  };
  const headerCells = table.headers.map((h) => ({ value: h, numeric: false }));
  const rows = [renderRow(1, headerCells)];
  table.rows.forEach((row, i) => rows.push(renderRow(i + 2, row)));
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
    ...rows,
    "</sheetData></worksheet>",
  ].join("");
}

async function toXlsx(table, { sheetName = "Export" } = {}) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      "</Types>"
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>"
  );
  zip.file(
    "xl/workbook.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<sheets><sheet name="${escapeXml(sanitizeSheetName(sheetName))}" sheetId="1" r:id="rId1"/></sheets></workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      "</Relationships>"
  );
  zip.file("xl/worksheets/sheet1.xml", worksheetXml(table));
  return zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
}

/* ---------------- orchestrator ---------------- */

/** Sanitised download file name ending with the format extension. */
function fileNameFor(requested, extension) {
  const cleaned = String(requested == null ? "" : requested)
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  const base = cleaned || "accounting-export";
  return base.toLowerCase().endsWith(`.${extension}`) ? base : `${base}.${extension}`;
}

/**
 * Render documents through a profile into a downloadable buffer.
 * @returns {Promise<{buffer:Buffer, contentType:string, extension:string, rowCount:number, columnCount:number}>}
 */
async function exportDocuments({ documents, profile, format = "csv" } = {}) {
  const fmt = String(format || "csv").toLowerCase();
  if (!FORMATS[fmt]) {
    throw exportError(`Unsupported format: ${fmt}. Allowed: ${Object.keys(FORMATS).join(", ")}`);
  }
  const validated = validateProfile(profile);
  const table = buildExportRows(documents, validated);
  let buffer;
  if (fmt === "csv") {
    buffer = Buffer.from(toCsv(table, { delimiter: validated.delimiter }), "utf8");
  } else if (fmt === "xml") {
    buffer = Buffer.from(toXml(table, { rootName: validated.rootName, rowName: validated.rowName }), "utf8");
  } else {
    buffer = await toXlsx(table, { sheetName: validated.sheetName });
  }
  return {
    buffer,
    contentType: FORMATS[fmt].contentType,
    extension: FORMATS[fmt].extension,
    rowCount: table.rows.length,
    columnCount: table.columns.length,
  };
}

module.exports = {
  FORMATS,
  validateProfile,
  defaultProfileFromTemplate,
  buildExportRows,
  toCsv,
  toXml,
  toXlsx,
  exportDocuments,
  fileNameFor,
  sanitizeXmlName,
  sanitizeSheetName,
};
