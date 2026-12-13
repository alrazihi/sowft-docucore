/**
 * Generic OCR post-processing: word-confidence filtering, regex
 * replacements, whitespace cleanup, and structured entity extraction.
 * All steps are opt-in; with no options the input is returned unchanged.
 */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/g;
const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/g;
const ISO_DATE_RE = /\b\d{4}-\d{1,2}-\d{1,2}\b/g;
const DOTTED_DATE_RE = /\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g;
const AMOUNT_RE = /(?:[$€£]\s?\d{1,3}(?:[,\s]\d{3})*(?:\.\d{1,2})?|\d{1,3}(?:[,\s]\d{3})*\.\d{2}\s?(?:USD|EUR|GBP|EGP|AED|SAR|دولار|يورو|ج\.م|ر\.س)?)/g;
const PERCENT_RE = /\d+(?:\.\d+)?\s?%/g;
const NUMBER_RE = /\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+\.\d+|\d+/g;

function unique(list) {
  return [...new Set(list)];
}

function extractEntities(text) {
  const t = String(text || "");
  const emails = unique(t.match(EMAIL_RE) || []);
  const urls = unique((t.match(URL_RE) || []).map((u) => u.replace(/[.,;:]+$/, "")));
  const phones = unique(
    (t.match(PHONE_RE) || []).filter((p) => {
      const digits = p.replace(/\D/g, "");
      return digits.length >= 9 && digits.length <= 15;
    })
  );
  const dates = unique([...(t.match(ISO_DATE_RE) || []), ...(t.match(DOTTED_DATE_RE) || [])]);
  const amounts = unique(t.match(AMOUNT_RE) || []);
  const percentages = unique(t.match(PERCENT_RE) || []);
  const numbers = unique((t.match(NUMBER_RE) || []).slice(0, 50));
  return { emails, urls, phones, dates, amounts, percentages, numbers };
}

function collapseWhitespace(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Rejoin words hyphenated across a line break ("exam-\nple" → "example"). */
function joinHyphenatedLines(text) {
  return String(text || "").replace(/(\p{L})-[ \t]*\n[ \t]*(\p{L})/gu, "$1$2");
}

function applyReplacements(text, rules) {
  let out = String(text || "");
  if (!Array.isArray(rules)) return out;
  for (const rule of rules) {
    if (!rule || typeof rule.pattern !== "string" || !rule.pattern) continue;
    try {
      const re = new RegExp(rule.pattern, typeof rule.flags === "string" ? rule.flags : "g");
      out = out.replace(re, rule.replacement == null ? "" : String(rule.replacement));
    } catch (err) {
      // Invalid rule patterns are skipped, never fatal to the request.
    }
  }
  return out;
}

/**
 * @param {{text: string, words?: Array<{text: string, confidence: number}>}} result
 * @param {object} options { minWordConfidence, replacements, collapseWhitespace, joinHyphenated, extractEntities }
 * @returns {{text: string, words: array|undefined, entities: object|undefined}}
 */
function applyPostProcessing(result, options = {}) {
  const opts = options || {};
  let text = String((result && result.text) || "");
  let words = result && Array.isArray(result.words) ? result.words : undefined;

  const minConf = Number(opts.minWordConfidence);
  if (Number.isFinite(minConf) && minConf > 0 && words) {
    words = words.filter((w) => w && typeof w.text === "string" && (w.confidence == null || w.confidence >= minConf));
    text = words.map((w) => w.text).join(" ");
  }
  if (opts.joinHyphenated) text = joinHyphenatedLines(text);
  if (opts.replacements) text = applyReplacements(text, opts.replacements);
  if (opts.collapseWhitespace) text = collapseWhitespace(text);

  return {
    text,
    words,
    entities: opts.extractEntities ? extractEntities(text) : undefined,
  };
}

module.exports = { extractEntities, collapseWhitespace, joinHyphenatedLines, applyReplacements, applyPostProcessing };
