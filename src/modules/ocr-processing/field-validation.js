/**
 * Cross-field validation and confidence routing (real-world roadmap
 * Bulk 3).
 *
 * OCR output used to be trusted as-read: a misread digit in an invoice
 * total, an IBAN with a broken checksum, or a due date before the
 * issue date all passed silently into downstream systems. This module
 * adds explainable, locale-aware sanity checks over extracted fields:
 *
 *  - invoice arithmetic: total ≈ net (HT) + tax (TVA/VAT) within a
 *    tolerance of max(0.02, 0.1% of total) unless overridden;
 *  - IBAN mod-97 checksum (ISO 13616);
 *  - Algerian RIB key (bank + agency + account + 2-digit key). A key
 *    mismatch is a *warning*, not a failure: the formula is applied
 *    to the first 18 digits, but some issuers print legacy variants,
 *    so a mismatch alone must not block auto-acceptance;
 *  - date order: due date must not precede the issue date.
 *
 * Checks operate on canonical invoice fields ({total, net, tax,
 * issueDate, dueDate, iban, rib}) filled from structured/extraction
 * fields first (template values win) and gaps filled by heuristic
 * labelled extraction over the raw OCR text (EN/FR/AR labels).
 * Every check reports `pass | fail | warn | skip` with the inputs it
 * used, so a reviewer can see *why* a document was routed to review.
 *
 * Routing (`routeByConfidence`) then decides auto-accept vs review
 * from document confidence, per-field confidences (with optional
 * per-template-field thresholds) and validation failures. Thresholds
 * come from OCR_REVIEW_MIN_CONFIDENCE (default 70) and
 * OCR_REVIEW_MIN_FIELD_CONFIDENCE (default 75).
 *
 * @module modules/ocr-processing/field-validation
 */
const { normalizeAmount } = require("../document-repository/duplicates");

/* ---------------- text folding / dates / amounts ---------------- */

/** Fold text for label matching: accents/diacritics gone, lowercase. */
function foldForMatch(text) {
  return String(text == null ? "" : text)
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[\u064B-\u0652\u0670]/g, "")
    .replace(/\u0640/g, "")
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase();
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** Parse ISO / DD/MM/YYYY / DD.MM.YYYY / DD-MM-YYYY into YYYY-MM-DD. */
function parseAnyDate(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const v = String(value).trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return isoIfReal(Number(m[1]), Number(m[2]), Number(m[3]));
  m = v.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})/);
  if (m) {
    let year = Number(m[3]);
    if (m[3].length === 2) year = year <= 49 ? 2000 + year : 1900 + year;
    return isoIfReal(year, Number(m[2]), Number(m[1]));
  }
  return null;
}

function isoIfReal(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Normalise an amount-ish value to a number (2dp), or null. */
function amountOf(value) {
  if (value == null) return null;
  const raw = typeof value === "object" ? (value.value ?? value.raw ?? null) : value;
  if (raw == null || String(raw).trim() === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? round2(raw) : null;
  const neg = /^\s*-/.test(String(raw));
  const normalized = normalizeAmount(raw);
  if (!normalized) return null;
  const n = Number(normalized);
  return neg ? -n : n;
}

function rawOf(value) {
  if (value == null) return "";
  if (typeof value === "object") return String(value.raw ?? value.value ?? "");
  return String(value);
}

/* ---------------- field-name classification ---------------- */

/**
 * Map a structured field name (any language/local naming) onto a
 * canonical invoice field key, or null when unrecognised.
 */
function classifyFieldKey(name) {
  const c = foldForMatch(name).replace(/[^\p{L}\p{N}]+/gu, "");
  if (!c) return null;
  if (c.includes("iban")) return "iban";
  if (c.includes("rib") || c.includes("rip")) return "rib";
  if (c.includes("due") || c.includes("echeance") || c.includes("استحقاق")) return "dueDate";
  if (c.includes("issue") || c.includes("emission")) return "issueDate";
  const isNet =
    c.includes("قبلالضريبة") ||
    c.includes("subtotal") || c.includes("soustotal") ||
    c.includes("montantnet") || c.includes("montantht") || c.includes("netamount") || c.startsWith("net") || c === "ht" || c.endsWith("totalht") ||
    c.includes("exvat") || c.includes("beforetax") || c.includes("horstaxe") ||
    c.includes("صافي");
  if (isNet) return "net";
  if (c.includes("tva") || c.includes("tax")) return "tax";
  if (
    c.includes("total") || c.includes("ttc") || c.includes("amountdue") ||
    c.includes("المجموع") || c.includes("الاجمالي") || c.includes("المبلغالكلي")
  ) return "total";
  if (c.includes("date") || c.includes("تاريخ")) return "issueDate";
  return null;
}

function canonicalizeStructured(fields) {
  const out = {};
  if (!fields) return out;
  const entries = Array.isArray(fields)
    ? fields.map((f) => [f && f.name, f])
    : Object.entries(fields);
  for (const [name, value] of entries) {
    const key = classifyFieldKey(name);
    if (!key || out[key]) continue;
    const raw = rawOf(value);
    if (key === "total" || key === "net" || key === "tax") {
      const amount = amountOf(value);
      if (amount == null) continue;
      out[key] = { value: amount, raw, source: "structured" };
    } else if (key === "issueDate" || key === "dueDate") {
      const iso = parseAnyDate(raw);
      if (!iso) continue;
      out[key] = { value: iso, raw, source: "structured" };
    } else if (key === "iban") {
      const cleaned = String(raw).replace(/\s+/g, "").toUpperCase();
      if (!cleaned) continue;
      out[key] = { value: cleaned, raw, source: "structured" };
    } else if (key === "rib") {
      const digits = String(raw).replace(/[\s-]/g, "");
      if (!digits) continue;
      out[key] = { value: digits, raw, source: "structured" };
    }
  }
  return out;
}

/* ---------------- individual checks ---------------- */

function invoiceArithmeticCheck(used, tolerance) {
  const total = used.total ? used.total.value : null;
  const net = used.net ? used.net.value : null;
  const tax = used.tax ? used.tax.value : null;
  const missing = [];
  if (total == null) missing.push("total");
  if (net == null) missing.push("net");
  if (tax == null) missing.push("tax");
  if (missing.length) {
    return {
      name: "invoice-arithmetic", status: "skip",
      expected: null, actual: total, difference: null, tolerance: null,
      inputs: { total, net, tax }, missing,
    };
  }
  const expected = round2(net + tax);
  const difference = round2(Math.abs(total - expected));
  const tol = tolerance != null && Number.isFinite(Number(tolerance))
    ? Number(tolerance)
    : Math.max(0.02, round2(total * 0.001));
  return {
    name: "invoice-arithmetic",
    status: difference <= tol ? "pass" : "fail",
    expected, actual: total, difference, tolerance: tol,
    inputs: { total, net, tax },
  };
}

function validateInvoiceConsistency(fields, opts = {}) {
  return invoiceArithmeticCheck(canonicalizeStructured(fields), opts.tolerance);
}

function dateOrderCheck(used) {
  const issueDate = used.issueDate ? used.issueDate.value : null;
  const dueDate = used.dueDate ? used.dueDate.value : null;
  if (!issueDate || !dueDate) {
    return { name: "date-order", status: "skip", issueDate, dueDate, reason: "issue and/or due date missing" };
  }
  return {
    name: "date-order",
    status: dueDate < issueDate ? "fail" : "pass",
    issueDate, dueDate,
  };
}

/** Standalone date-order check over two date-ish values. */
function validateDateOrder(issueDate, dueDate) {
  const used = {
    issueDate: issueDate ? { value: parseAnyDate(issueDate) } : null,
    dueDate: dueDate ? { value: parseAnyDate(dueDate) } : null,
  };
  return dateOrderCheck(used);
}

function ibanMod97(cleaned) {
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of code) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

function ibanCheck(value) {
  const cleaned = String(value == null ? "" : value).replace(/[\s-]/g, "").toUpperCase();
  if (!cleaned) return { name: "iban-checksum", status: "skip", value: null };
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(cleaned)) {
    return { name: "iban-checksum", status: "fail", value: cleaned, reason: "invalid-format" };
  }
  const mod97 = ibanMod97(cleaned);
  return {
    name: "iban-checksum",
    status: mod97 === 1 ? "pass" : "fail",
    value: cleaned, country: cleaned.slice(0, 2), mod97,
    ...(mod97 !== 1 ? { reason: "invalid-checksum" } : {}),
  };
}

function validateIban(value) {
  return ibanCheck(value);
}

function ribCheck(value) {
  const digits = String(value == null ? "" : value).replace(/[\s-]/g, "");
  if (!digits) return { name: "rib-key", status: "skip", value: null };
  if (!/^\d{20}$/.test(digits)) {
    return { name: "rib-key", status: "fail", value: digits, reason: "invalid-format" };
  }
  // Algerian RIB: bank(3) + agency(3) + account(12) + key(2), where
  // key = 97 - (first18 mod 97), with mod 0 yielding key 97. The first
  // 18 digits exceed Number.MAX_SAFE_INTEGER, so use BigInt. A key
  // mismatch warns rather than fails: a few issuers print legacy key
  // variants, and the key alone should not block processing.
  const base = digits.slice(0, 18);
  const mod = BigInt(base) % 97n;
  const expectedKey = String(mod === 0n ? 97 : 97 - Number(mod)).padStart(2, "0");
  const actualKey = digits.slice(18);
  const pass = actualKey === expectedKey;
  return {
    name: "rib-key",
    status: pass ? "pass" : "warn",
    value: digits, expectedKey, actualKey,
    ...(pass ? {} : { reason: "key-mismatch" }),
  };
}

function validateAlgerianRib(value) {
  return ribCheck(value);
}

/* ---------------- labelled text extraction ---------------- */

const AMOUNT_TOKEN_RE = /(?<![\d.,/-])-?\d{1,3}(?:[ ]\d{3})+(?:[.,]\d{2})(?!\d)|(?<![\d.,/-])-?\d{1,3}(?:[.,]\d{3})+[.,]\d{2}(?!\d)|(?<![\d.,/-])-?\d+[.,]\d{2}(?!\d)|(?<![\d.,/-])-?\d+\s*(?:DZD|DA|EUR|USD|GBP)(?![A-Z0-9])/gi;
const DATE_TOKEN_RE = /\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4}|\d{1,2}-\d{1,2}-\d{4}/g;

const TOTAL_LABELS = [
  /total\s+ttc\b/, /grand\s+total\b/, /amount\s+due\b/, /total\s+general\b/,
  /montant\s+total\b/, /total\s+a\s+payer\b/, /net\s+a\s+payer\b/,
  /المجموع/, /الاجمالي/, /المبلغ الاجمالي/, /المبلغ الكلي/,
];
const NET_LABELS = [
  /total\s+ht\b/, /sous[-\s]*total\b/, /sub[-\s]*total\b/,
  /montant\s+net\b/, /net\s+amount\b/, /\bnet\b/,
  /ex\s*vat\b/, /before\s+tax\b/, /hors\s+taxe/,
  /المبلغ قبل الضريبة/, /قبل الضريبة/, /صافي المبلغ/, /المبلغ الصافي/,
];
const TAX_LABELS = [
  /\btva\b/, /\bvat\b/, /\btaxes\b/, /\btax\b/,
  /ضريبة القيمة المضافة/, /ضريبة/,
];
const GENERIC_TOTAL_LABELS = [/\btotal\b/, /المبلغ/];

const DUE_LABELS = [
  /date\s*d['’]?echeance/, /due\s+date/, /payment\s+due/, /payable\s+by/,
  /تاريخ الاستحقاق/, /الاستحقاق/, /تاريخ الدفع/,
];
const ISSUE_LABELS = [
  /date\s*d['’]?emission/, /date\s*de\s+facturation/, /\bemission\b/,
  /issue\s+date/, /\bissued\b/, /بتاريخ/, /تاريخ الفاتورة/,
];
const GENERIC_DATE_LABELS = [/\bdate\s*[:]/, /\bdate\b/, /تاريخ/];

/** Clone a pattern with the global flag, so exec() advances. */
function globalPattern(pattern) {
  return pattern.flags.includes("g") ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
}

function findLabelMatches(line, patterns) {
  const matches = [];
  for (const pattern of patterns) {
    const re = globalPattern(pattern);
    let m;
    while ((m = re.exec(line)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return matches.sort((a, b) => a.start - b.start);
}

function extractAmountsFromText(text) {
  const folded = foldForMatch(text);
  const fields = {};
  const lines = folded.split(/\r?\n/);
  const labelSets = [
    ["total", TOTAL_LABELS],
    ["net", NET_LABELS],
    ["tax", TAX_LABELS],
  ];
  for (const line of lines) {
    const amounts = [];
    AMOUNT_TOKEN_RE.lastIndex = 0;
    let am;
    while ((am = AMOUNT_TOKEN_RE.exec(line)) !== null) {
      amounts.push({ start: am.index, end: am.index + am[0].length, raw: am[0] });
    }
    if (!amounts.length) continue;
    // Assign each amount to the nearest preceding specific label.
    const spans = [];
    for (const [key, patterns] of labelSets) {
      for (const span of findLabelMatches(line, patterns)) spans.push({ ...span, key });
    }
    spans.sort((a, b) => a.start - b.start);
    const usedAmounts = new Set();
    for (const span of spans) {
      if (fields[span.key]) continue;
      const candidate = amounts.find((a) => a.start >= span.end && !usedAmounts.has(a.start));
      if (!candidate) continue;
      const value = amountOf(candidate.raw);
      if (value == null) continue;
      fields[span.key] = { value, raw: candidate.raw.trim(), source: "text" };
      usedAmounts.add(candidate.start);
    }
    // Generic "total"/"المبلغ" fallback only fills gaps, and never
    // reuses an amount already taken by a specific label (so a lone
    // "المبلغ قبل الضريبة" line cannot invent a total).
    if (!fields.total) {
      for (const span of findLabelMatches(line, GENERIC_TOTAL_LABELS)) {
        if (spans.some((s) => span.start < s.end && s.start < span.end)) continue;
        const candidate = amounts.find((a) => a.start >= span.end && !usedAmounts.has(a.start));
        if (!candidate) continue;
        const value = amountOf(candidate.raw);
        if (value == null) continue;
        fields.total = { value, raw: candidate.raw.trim(), source: "text" };
        break;
      }
    }
  }
  return fields;
}

function extractDateAfterLabel(folded, patterns) {
  for (const pattern of patterns) {
    const re = globalPattern(pattern);
    let m;
    while ((m = re.exec(folded)) !== null) {
      const window = folded.slice(m.index + m[0].length, m.index + m[0].length + 48);
      DATE_TOKEN_RE.lastIndex = 0;
      const dm = DATE_TOKEN_RE.exec(window);
      if (dm) {
        const iso = parseAnyDate(dm[0]);
        if (iso) return { value: iso, raw: dm[0], source: "text" };
      }
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return null;
}

function extractIbanFromText(text) {
  const upper = String(text || "").toUpperCase().replace(/[ \t]+/g, " ");
  const re = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g;
  const candidates = [];
  let m;
  while ((m = re.exec(upper)) !== null) {
    const cleaned = m[0].replace(/\s+/g, "");
    if (cleaned.length >= 15 && cleaned.length <= 34) candidates.push({ cleaned, raw: m[0] });
  }
  if (!candidates.length) return null;
  const valid = candidates.find((c) => ibanCheck(c.cleaned).status === "pass");
  const chosen = valid || candidates[0];
  return { value: chosen.cleaned, raw: chosen.raw.trim(), source: "text" };
}

function extractRibFromText(text) {
  const re = /\b\d{3}[ ]\d{3}[ ]\d{12}[ ]\d{2}\b|\b\d{20}\b/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const digits = m[0].replace(/\s+/g, "");
    return { value: digits, raw: m[0].trim(), source: "text" };
  }
  return null;
}

/**
 * Heuristically extract canonical invoice fields from raw OCR text.
 * @returns {{fields: Object<string, {value:any, raw:string, source:string}>}}
 */
function extractInvoiceFields(text) {
  const t = String(text == null ? "" : text);
  if (!t.trim()) return { fields: {} };
  const fields = extractAmountsFromText(t);
  const folded = foldForMatch(t);
  const due = extractDateAfterLabel(folded, DUE_LABELS);
  if (due) fields.dueDate = due;
  const issue = extractDateAfterLabel(folded, ISSUE_LABELS) || extractDateAfterLabel(folded, GENERIC_DATE_LABELS);
  if (issue) fields.issueDate = issue;
  const iban = extractIbanFromText(t);
  if (iban) fields.iban = iban;
  const rib = extractRibFromText(t);
  if (rib) fields.rib = rib;
  return { fields };
}

/* ---------------- whole-document validation ---------------- */

const CANONICAL_KEYS = ["total", "net", "tax", "issueDate", "dueDate", "iban", "rib"];

/**
 * Validate a document from structured fields and/or raw OCR text.
 * Structured values win; text extraction fills gaps.
 * @returns {{valid:boolean, checks:Object[], fieldsUsed:Object, summary:Object}}
 */
function validateExtractedDocument({ text = null, fields = null, tolerance = null } = {}) {
  const structured = canonicalizeStructured(fields);
  const extracted = text ? extractInvoiceFields(text).fields : {};
  const used = {};
  for (const key of CANONICAL_KEYS) {
    if (structured[key]) used[key] = structured[key];
    else if (extracted[key]) used[key] = extracted[key];
  }
  const checks = [
    invoiceArithmeticCheck(used, tolerance),
    dateOrderCheck(used),
    ibanCheck(used.iban ? used.iban.value : null),
    ribCheck(used.rib ? used.rib.value : null),
  ];
  const summary = { passed: 0, failed: 0, warned: 0, skipped: 0, message: "" };
  for (const check of checks) {
    if (check.status === "pass") summary.passed += 1;
    else if (check.status === "fail") summary.failed += 1;
    else if (check.status === "warn") summary.warned += 1;
    else summary.skipped += 1;
  }
  summary.message =
    `${summary.passed} passed, ${summary.failed} failed, ${summary.warned} warned, ${summary.skipped} skipped`;
  return {
    valid: summary.failed === 0,
    checks,
    fieldsUsed: used,
    summary,
  };
}

/* ---------------- confidence routing ---------------- */

function envThreshold(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Decide auto-accept vs human review.
 * @param {Object} input
 * @param {number|null} [input.confidence] document confidence 0-100
 *   (null skips the document-level check — e.g. embedded-text PDFs,
 *   whose confidence is 0 by convention)
 * @param {Object|Array} [input.fieldConfidences] map name->confidence
 *   or [{name, confidence}]
 * @param {Object} [input.fieldThresholds] per-field minimum confidence
 * @param {Object} [input.validation] output of validateExtractedDocument
 */
function routeByConfidence({
  confidence = null,
  fieldConfidences = null,
  fieldThresholds = {},
  validation = null,
} = {}) {
  const minConfidence = envThreshold("OCR_REVIEW_MIN_CONFIDENCE", 70);
  const minFieldConfidence = envThreshold("OCR_REVIEW_MIN_FIELD_CONFIDENCE", 75);
  const reasons = [];
  let requiredReview = false;

  if (confidence != null && Number.isFinite(Number(confidence))) {
    if (Number(confidence) < minConfidence) {
      requiredReview = true;
      reasons.push(`document-confidence ${Number(confidence)} below ${minConfidence}`);
    }
  }

  if (validation && Array.isArray(validation.checks)) {
    const failed = validation.checks.filter((c) => c.status === "fail").map((c) => c.name);
    if (failed.length || validation.valid === false) {
      requiredReview = true;
      reasons.push(`validation-failed: ${failed.join(", ") || "invalid"}`);
    }
  }

  const entries = Array.isArray(fieldConfidences)
    ? fieldConfidences.map((f) => [f && f.name, f && f.confidence])
    : Object.entries(fieldConfidences || {});
  for (const [name, conf] of entries) {
    if (!name || conf == null || !Number.isFinite(Number(conf))) continue;
    const threshold = fieldThresholds && fieldThresholds[name] != null && Number.isFinite(Number(fieldThresholds[name]))
      ? Number(fieldThresholds[name])
      : minFieldConfidence;
    if (Number(conf) < threshold) {
      requiredReview = true;
      reasons.push(`field '${name}' confidence ${Number(conf)} below ${threshold}`);
    }
  }

  return {
    route: requiredReview ? "review" : "auto-accept",
    reasons,
    requiredReview,
    thresholds: { minConfidence, minFieldConfidence },
  };
}

module.exports = {
  foldForMatch,
  parseAnyDate,
  classifyFieldKey,
  validateInvoiceConsistency,
  validateIban,
  validateAlgerianRib,
  validateDateOrder,
  extractInvoiceFields,
  validateExtractedDocument,
  routeByConfidence,
};
