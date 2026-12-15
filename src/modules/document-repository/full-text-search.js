/**
 * Full-text search over extracted document text (real-world roadmap
 * Bulk 6).
 *
 * Registered documents carry OCR text (`extractedText`), a title and
 * — for form-extract runs — structured field values
 * (`metadata.extractedFields`). This module searches all three with
 * the same locale-insensitive folding used for duplicate detection
 * (Bulk 2: case, accents and Arabic diacritics ignored), ranks by
 * term hits plus title/phrase bonuses, and returns a highlighted
 * snippet (offsets into the snippet string) around the first match.
 *
 * Semantics: every query term must match somewhere in the document
 * (AND). Filters apply before scoring: language (`metadata.lang`),
 * creation date range (`dateFrom`/`dateTo`, ISO or DD/MM/YYYY),
 * template (`metadata.template` / `metadata.templateKey` / docType)
 * and docType. Deleted documents are never returned.
 *
 * Saved searches (name + query + filters) live in an in-memory store
 * with the same lifecycle as zone sets/form templates; run them via
 * `POST /api/v1/search/saved/:id/run`.
 *
 * @module modules/document-repository/full-text-search
 */
const { normalizeTextForFingerprint } = require("./duplicates");
const { parseAnyDate } = require("../ocr-processing/field-validation");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_SNIPPET_WORDS = 14;
const MAX_SCAN_DOCUMENTS = 10000;
const SAVED_FILTER_KEYS = ["lang", "dateFrom", "dateTo", "template", "docType", "tenantId"];

function searchError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/* ---------------- tokenisation ---------------- */

/** Folded query terms (deduped, order preserved). */
function tokenizeQuery(query) {
  const folded = normalizeTextForFingerprint(query || "");
  if (!folded) return [];
  return [...new Set(folded.split(" ").filter(Boolean))];
}

/**
 * Words of a text with exact offsets, each carrying its folded form
 * (punctuation removed) for substring term matching.
 */
function tokenizeWords(text) {
  const words = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const folded = normalizeTextForFingerprint(m[0]).replace(/ /g, "");
    if (!folded) continue;
    words.push({ raw: m[0], folded, start: m.index, end: m.index + m[0].length });
  }
  return words;
}

function termMatchesWord(term, foldedWord) {
  return foldedWord.includes(term);
}

/* ---------------- snippet ---------------- */

/**
 * Snippet around the first matching word: ±radiusWords of context,
 * ellipses when truncated, and match spans (offsets into the snippet
 * string, `term` = the query term that matched).
 */
function buildSnippet(text, terms, radiusWords = DEFAULT_SNIPPET_WORDS) {
  const source = String(text || "");
  if (!source.trim() || !terms.length) return { text: "", matches: [] };
  const words = tokenizeWords(source);
  const firstIndex = words.findIndex((w) => terms.some((t) => termMatchesWord(t, w.folded)));
  if (firstIndex === -1) return { text: "", matches: [] };
  const from = Math.max(0, firstIndex - radiusWords);
  const to = Math.min(words.length - 1, firstIndex + radiusWords);
  const sliceStart = words[from].start;
  const sliceEnd = words[to].end;
  const prefix = from > 0 ? "…" : "";
  const suffix = to < words.length - 1 ? "…" : "";
  const snippetText = prefix + source.slice(sliceStart, sliceEnd) + suffix;
  const matches = [];
  for (let i = from; i <= to; i += 1) {
    const word = words[i];
    const term = terms.find((t) => termMatchesWord(t, word.folded));
    if (!term) continue;
    matches.push({ start: prefix.length + (word.start - sliceStart), end: prefix.length + (word.end - sliceStart), term });
  }
  return { text: snippetText, matches };
}

/* ---------------- scoring + filters ---------------- */

function extractedFieldsText(doc) {
  const fields = doc && doc.metadata && doc.metadata.extractedFields;
  if (!fields || typeof fields !== "object") return "";
  return Object.values(fields).map((v) => (v == null ? "" : String(v))).join(" ");
}

function searchableParts(doc) {
  return {
    text: doc.extractedText || "",
    title: doc.title || "",
    fields: extractedFieldsText(doc),
  };
}

function scoreDocument(doc, terms) {
  const parts = searchableParts(doc);
  const allText = [parts.title, parts.text, parts.fields].filter(Boolean).join("\n");
  const words = tokenizeWords(allText);
  const titleFolded = normalizeTextForFingerprint(parts.title);
  let score = 0;
  const matchedTerms = [];
  for (const term of terms) {
    let hits = 0;
    for (const w of words) if (termMatchesWord(term, w.folded)) hits += 1;
    if (hits === 0) return null; // AND semantics: every term must hit
    matchedTerms.push(term);
    score += hits;
    if (titleFolded.includes(term)) score += 5;
  }
  if (terms.length > 1) {
    const phrase = terms.join(" ");
    if (normalizeTextForFingerprint(allText).includes(phrase)) score += 10;
  }
  return { score, matchedTerms };
}

function applyFilters(docs, filters) {
  const lang = filters.lang ? String(filters.lang) : null;
  const template = filters.template ? String(filters.template) : null;
  const docType = filters.docType ? String(filters.docType) : null;
  const dateFrom = filters.dateFrom ? parseAnyDate(filters.dateFrom) : null;
  const dateTo = filters.dateTo ? parseAnyDate(filters.dateTo) : null;
  if (filters.dateFrom && !dateFrom) throw searchError(`Invalid dateFrom: ${filters.dateFrom}`);
  if (filters.dateTo && !dateTo) throw searchError(`Invalid dateTo: ${filters.dateTo}`);
  return (docs || []).filter((doc) => {
    if (!doc || doc.status === "deleted") return false;
    const meta = doc.metadata || {};
    if (lang && meta.lang !== lang) return false;
    if (docType && doc.docType !== docType) return false;
    if (template && !(meta.template === template || meta.templateKey === template || doc.docType === template)) return false;
    if (dateFrom || dateTo) {
      const day = String(doc.createdAt || "").slice(0, 10);
      if (dateFrom && day < dateFrom) return false;
      if (dateTo && day > dateTo) return false;
    }
    return true;
  });
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

function clampOffset(offset) {
  const n = Number(offset);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Search documents (already tenant-scoped by the caller).
 * @returns {{query:string, total:number, limit:number, offset:number, results:Object[]}}
 */
function searchDocuments(documents, { query, filters = {}, limit = DEFAULT_LIMIT, offset = 0, snippetWords = DEFAULT_SNIPPET_WORDS } = {}) {
  const terms = tokenizeQuery(query);
  if (!terms.length) throw searchError("q is required and must contain searchable text");
  const lim = clampLimit(limit);
  const off = clampOffset(offset);
  const filtered = applyFilters((documents || []).slice(0, MAX_SCAN_DOCUMENTS), filters);
  const scored = [];
  for (const doc of filtered) {
    const scoredDoc = scoreDocument(doc, terms);
    if (!scoredDoc) continue;
    const parts = searchableParts(doc);
    const snippet = buildSnippet(parts.text, terms, snippetWords).text
      ? buildSnippet(parts.text, terms, snippetWords)
      : buildSnippet([parts.title, parts.fields].filter(Boolean).join("\n"), terms, snippetWords);
    scored.push({
      documentId: doc.id,
      title: doc.title || null,
      docType: doc.docType || null,
      lang: (doc.metadata && doc.metadata.lang) || null,
      template: (doc.metadata && (doc.metadata.templateKey || doc.metadata.template)) || null,
      createdAt: doc.createdAt || null,
      score: scoredDoc.score,
      matchedTerms: scoredDoc.matchedTerms,
      snippet,
    });
  }
  scored.sort((a, b) => b.score - a.score || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return {
    query: String(query).trim(),
    total: scored.length,
    limit: lim,
    offset: off,
    results: scored.slice(off, off + lim),
  };
}

/* ---------------- saved searches ---------------- */

function validateSavedSearchInput(input = {}) {
  if (!input || typeof input !== "object") throw searchError("saved search must be an object");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw searchError("name is required");
  if (name.length > 100) throw searchError("name must be at most 100 characters");
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) throw searchError("query is required");
  const rawFilters = input.filters && typeof input.filters === "object" ? input.filters : {};
  const filters = {};
  for (const key of SAVED_FILTER_KEYS) {
    const value = rawFilters[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string") throw searchError(`filters.${key} must be a string`);
    filters[key] = value.trim();
    if (!filters[key]) delete filters[key];
  }
  if (filters.dateFrom && !parseAnyDate(filters.dateFrom)) throw searchError(`Invalid filters.dateFrom: ${filters.dateFrom}`);
  if (filters.dateTo && !parseAnyDate(filters.dateTo)) throw searchError(`Invalid filters.dateTo: ${filters.dateTo}`);
  return { name, query, filters };
}

function createSavedSearchStore() {
  const items = new Map();
  let counter = 0;
  return {
    create(input) {
      const { name, query, filters } = validateSavedSearchInput(input);
      const now = new Date().toISOString();
      const saved = { id: `ss_${++counter}`, name, query, filters, createdAt: now, updatedAt: now };
      items.set(saved.id, saved);
      return { ...saved, filters: { ...filters } };
    },
    list() {
      return [...items.values()].map((s) => ({ ...s, filters: { ...s.filters } }));
    },
    get(id) {
      const found = items.get(id);
      return found ? { ...found, filters: { ...found.filters } } : null;
    },
    remove(id) {
      return items.delete(id);
    },
    clear() {
      items.clear();
      counter = 0;
    },
  };
}

/** Process-wide saved-search store (same lifecycle as zone sets/form templates). */
const savedSearchStore = createSavedSearchStore();

module.exports = {
  tokenizeQuery,
  tokenizeWords,
  buildSnippet,
  scoreDocument,
  applyFilters,
  searchDocuments,
  validateSavedSearchInput,
  createSavedSearchStore,
  savedSearchStore,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
