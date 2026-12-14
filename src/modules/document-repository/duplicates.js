/**
 * Duplicate-document detection (real-world roadmap Bulk 2).
 *
 * Companies pay the same invoice twice when it arrives by email,
 * portal and paper. Every registered document therefore carries a
 * fingerprint computed at creation time:
 *  - fileSha256: SHA-256 of the stored original bytes (exact re-upload)
 *  - textSha256: SHA-256 of normalised extracted text (same document,
 *    re-scanned/re-exported — whitespace, case, accents and Arabic
 *    diacritics ignored)
 *  - businessKeys: invoice references, amounts and dates extracted
 *    from the text, for fuzzy matching when neither hash aligns
 *    (e.g. a re-typed or differently-scanned copy of the same bill)
 *
 * Scoring is explainable: each match reports its score and the
 * reasons that produced it. Stored fingerprints live in
 * `metadata.fingerprint`; documents registered before this feature
 * are fingerprinted on the fly from their stored content/text.
 *
 * @module modules/document-repository/duplicates
 */
const crypto = require("crypto");

const MIN_DUPLICATE_SCORE = 50;

/** Normalise text for fingerprinting (locale-insensitive). */
function normalizeTextForFingerprint(text) {
  if (!text) return "";
  let t = String(text).normalize("NFKC");
  t = t.replace(/[\u064B-\u0652\u0670]/g, ""); // Arabic diacritics (fathatan…sukun, superscript alef)
  t = t.replace(/\u0640/g, ""); // tatweel/kashida
  t = t.normalize("NFD").replace(/\p{Mn}/gu, ""); // fold Latin accents (é → e)
  t = t.toLowerCase();
  t = t.replace(/[^\p{L}\p{N}]+/gu, " ");
  return t.replace(/\s+/g, " ").trim();
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function fingerprintText(text) {
  const normalized = normalizeTextForFingerprint(text);
  return normalized ? sha256(normalized) : null;
}

function fingerprintBytes(buffer) {
  return buffer && buffer.length ? sha256(buffer) : null;
}

/** Decode repository content (raw base64 or data: URI) to a Buffer. */
function contentToBuffer(content) {
  if (!content) return null;
  if (Buffer.isBuffer(content)) return content;
  const s = String(content);
  const raw = s.startsWith("data:") ? s.split(",")[1] || "" : s;
  try {
    return Buffer.from(raw, "base64");
  } catch {
    return null;
  }
}

function normalizeAmount(raw) {
  if (raw == null) return null;
  let s = String(raw).replace(/[^\d.,]/g, "");
  if (!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    const decimalSep = lastComma > lastDot ? "," : ".";
    const thousandSep = decimalSep === "," ? "." : ",";
    s = s.split(thousandSep).join("");
    s = decimalSep === "," ? s.replace(",", ".") : s;
  } else if (lastComma > -1) {
    const parts = s.split(",");
    s = parts.length === 2 && parts[1].length === 2 ? parts.join(".") : parts.join("");
  } else if (lastDot > -1) {
    const parts = s.split(".");
    if (!(parts.length === 2 && parts[1].length === 2)) s = parts.join("");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n.toFixed(2) : null;
}

// Lookbehind guards stop a tail of an invoice reference ("…-42 100.00")
// from being read as a thousands-grouped amount.
const AMOUNT_RE = /(?<![\d.,-])\d{1,3}(?:[ ]\d{3})+(?:[.,]\d{2})(?!\d)|(?<![\d.,-])\d{1,3}(?:[.,]\d{3})+[.,]\d{2}(?!\d)|(?<![\d.,-])[$€£]?\s*\d+(?:[.,]\d{2})(?!\d)|(?<![\d.,-])[$€£]?\s*\d+\s*(?:DZD|DA|EUR|USD|GBP|€|\$)/g;
const ISO_DATE_RE = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
const DOTTED_DATE_RE = /\b(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\b/g;
const INVOICE_REF_PATTERNS = [
  /(?:facture|invoice|bill|rechnung|فاتورة)\s*(?:n°|no\.?|num(?:ber)?\.?|#|رقم)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{3,19})/gi,
  /\binv(?![A-Za-z])\s*[:#-]?\s*(\d[A-Za-z0-9\-/]{2,19})/gi,
  /(?:n°|ref(?:erence)?\.?)\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{3,19})/gi,
];

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function extractInvoiceRefs(text) {
  const refs = new Set();
  for (const pattern of INVOICE_REF_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const ref = String(match[1] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (ref.length < 4 || /^\d{4}$/.test(ref)) continue;
      refs.add(ref);
    }
  }
  return uniqueSorted([...refs]);
}

function extractAmounts(text) {
  const amounts = new Set();
  AMOUNT_RE.lastIndex = 0;
  let match;
  while ((match = AMOUNT_RE.exec(text)) !== null) {
    const normalized = normalizeAmount(match[0]);
    if (normalized && normalized !== "0.00") amounts.add(normalized);
  }
  return uniqueSorted([...amounts]);
}

function extractDates(text) {
  const dates = new Set();
  ISO_DATE_RE.lastIndex = 0;
  let match;
  while ((match = ISO_DATE_RE.exec(text)) !== null) {
    dates.add(`${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`);
  }
  DOTTED_DATE_RE.lastIndex = 0;
  while ((match = DOTTED_DATE_RE.exec(text)) !== null) {
    let year = match[3];
    if (year.length === 2) year = Number(year) <= 49 ? `20${year}` : `19${year}`;
    dates.add(`${year}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`);
  }
  return uniqueSorted([...dates]);
}

function extractBusinessKeys(text) {
  const t = String(text || "");
  if (!t.trim()) return { invoiceRefs: [], amounts: [], dates: [] };
  return {
    invoiceRefs: extractInvoiceRefs(t),
    amounts: extractAmounts(t),
    dates: extractDates(t),
  };
}

/**
 * Build the fingerprint stored with a document.
 * @param {{contentBuffer?: Buffer, content?: string, text?: string}} input
 */
function buildFingerprint({ contentBuffer = null, content = null, text = null } = {}) {
  const buffer = contentBuffer || contentToBuffer(content);
  return {
    fileSha256: fingerprintBytes(buffer),
    textSha256: fingerprintText(text),
    businessKeys: extractBusinessKeys(text),
  };
}

function emptyFingerprint() {
  return { fileSha256: null, textSha256: null, businessKeys: { invoiceRefs: [], amounts: [], dates: [] } };
}

/** Stored fingerprint if present, else computed on the fly (legacy docs). */
function fingerprintOfDocument(doc) {
  const stored = doc && doc.metadata && doc.metadata.fingerprint;
  if (stored && (stored.fileSha256 || stored.textSha256)) {
    return {
      fileSha256: stored.fileSha256 || null,
      textSha256: stored.textSha256 || null,
      businessKeys: {
        invoiceRefs: (stored.businessKeys && stored.businessKeys.invoiceRefs) || [],
        amounts: (stored.businessKeys && stored.businessKeys.amounts) || [],
        dates: (stored.businessKeys && stored.businessKeys.dates) || [],
      },
    };
  }
  if (!doc) return emptyFingerprint();
  return buildFingerprint({ content: doc.content, text: doc.extractedText });
}

function intersection(a, b) {
  const setB = new Set(b || []);
  return (a || []).filter((v) => setB.has(v));
}

/**
 * Score a candidate fingerprint against a stored one.
 * @returns {{score:number, reasons:string[]}|null} null below threshold
 */
function scoreFingerprint(candidate, against) {
  if (!candidate || !against) return null;
  if (candidate.fileSha256 && against.fileSha256 && candidate.fileSha256 === against.fileSha256) {
    return { score: 100, reasons: ["identical-file"] };
  }
  if (candidate.textSha256 && against.textSha256 && candidate.textSha256 === against.textSha256) {
    return { score: 95, reasons: ["identical-text"] };
  }
  const candKeys = candidate.businessKeys || {};
  const againstKeys = against.businessKeys || {};
  const refHits = intersection(candKeys.invoiceRefs, againstKeys.invoiceRefs);
  const amountHits = intersection(candKeys.amounts, againstKeys.amounts);
  const dateHits = intersection(candKeys.dates, againstKeys.dates);
  if (refHits.length && amountHits.length) {
    return { score: 85, reasons: ["same-invoice-ref", "same-amount"] };
  }
  if (refHits.length) {
    return { score: 70, reasons: ["same-invoice-ref"] };
  }
  if (amountHits.length && dateHits.length) {
    return { score: 55, reasons: ["same-amount", "same-date"] };
  }
  return null;
}

/**
 * Find duplicates of `fingerprint` among `documents` (already scoped
 * to one tenant by the caller). Deleted documents are skipped.
 */
function findDuplicates(fingerprint, documents, { excludeId = null, limit = 10 } = {}) {
  const matches = [];
  for (const doc of documents || []) {
    if (!doc || doc.id === excludeId || doc.status === "deleted") continue;
    const scored = scoreFingerprint(fingerprint, fingerprintOfDocument(doc));
    if (scored) {
      matches.push({ documentId: doc.id, title: doc.title || null, score: scored.score, reasons: scored.reasons });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, limit);
}

module.exports = {
  MIN_DUPLICATE_SCORE,
  normalizeTextForFingerprint,
  fingerprintText,
  fingerprintBytes,
  contentToBuffer,
  normalizeAmount,
  extractBusinessKeys,
  buildFingerprint,
  fingerprintOfDocument,
  scoreFingerprint,
  findDuplicates,
};
