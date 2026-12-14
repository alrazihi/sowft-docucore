/**
 * Predefined Algerian document templates (catalog in
 * config/algerian-templates.json).
 *
 * Each catalog entry carries trilingual names/descriptions/field
 * labels, anchor regexes that recognise the document type from OCR
 * text in Arabic, French, English, or bilingual AR-FR headers, plus
 * per-field language hints, format validations (NIN/NIF/NIS/RC/RIB/
 * dates/…) and text normalisation (Arabic/French pipelines).
 *
 * Seeded at startup as read-only (`predefined: true`) form templates
 * and matching zone sets; disable with SEED_PREDEFINED_TEMPLATES=false.
 */
const fs = require("fs");
const path = require("path");

const CATALOG_PATH = path.join(__dirname, "..", "..", "..", "config", "algerian-templates.json");

function loadCatalog() {
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  return (raw.templates || []).map((t) => ({
    ...t,
    fields: (t.fields || []).map((f) => ({ ...f, label: f.label || (f.labels && (f.labels.fra || f.labels.eng)) || f.name })),
  }));
}

const CATALOG = loadCatalog();

/* ---------------- validations ---------------- */

const VALIDATION_PATTERNS = {
  nin: /^\d{18}$/,
  nif: /^\d{15}(\d{5})?$/,
  nis: /^\d{15}$/,
  rc: /^\d{2}[A-B]\d{7}$/i,
  rib: /^\d{20}$/,
  matricule: /^\d{9,15}$/,
  vin: /^[A-HJ-NPR-Z0-9]{17}$/i,
  mrz: /^[A-Z0-9<]{30,}$/,
  plate: /^(\d{3,5}-\d{2,3}-\d{2}|\d{1,3}[A-Z]{1,3}\d{1,4})$/i,
};
// Code-like values are compared with separators removed (spaces, dashes
// kept only where they are part of the format, e.g. plates).
const STRIP_FOR_VALIDATION = new Set(["nin", "nif", "nis", "rc", "rib", "matricule", "vin", "mrz"]);

function cleanForValidation(value, type) {
  const v = String(value == null ? "" : value).trim().toUpperCase();
  if (type === "plate") return v.replace(/\s+/g, "");
  if (STRIP_FOR_VALIDATION.has(type)) return v.replace(/[\s-]/g, "");
  return v;
}

function isValidDateDz(value) {
  const v = String(value || "").trim();
  let m = v.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) {
    const day = Number(m[1]); const month = Number(m[2]); const year = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const year = Number(m[1]); const month = Number(m[2]); const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }
  return false;
}

/**
 * Validate an extracted value against a named format.
 * Returns null when the value is empty (nothing to validate), otherwise boolean.
 */
function validateValue(value, validation) {
  if (!validation) return null;
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null;
  if (validation === "date_dz" || validation === "date_document") return isValidDateDz(raw);
  const pattern = VALIDATION_PATTERNS[validation];
  if (!pattern) return null;
  return pattern.test(cleanForValidation(raw, validation));
}

/* ---------------- normalisation / enrichment ---------------- */

let arabicPipeline = null;
let frenchPipeline = null;
function pipelines() {
  if (!arabicPipeline) arabicPipeline = require("../../arabicPipeline");
  if (!frenchPipeline) frenchPipeline = require("../../frenchPipeline");
  return { arabicPipeline, frenchPipeline };
}

function normalizeValue(value, mode) {
  const text = String(value == null ? "" : value);
  if (!text.trim() || !mode) return text;
  try {
    const { arabicPipeline: ar, frenchPipeline: fr } = pipelines();
    if (mode === "arabic") {
      const out = ar.processArabicPipeline(text, {
        normalizeHamza: true, normalizeTaMarbuta: true, normalizeAlifMaqsura: true,
        normalizeTatweel: true, removeDiacritics: true,
      });
      return out.normalizedText || out.text || text;
    }
    if (mode === "french") {
      const out = fr.processFrenchPipeline(text, { accentMode: "default" });
      return out.normalizedText || out.text || text;
    }
  } catch (_) { /* normalisation is best-effort; keep the raw value */ }
  return text;
}

/**
 * Enrich extractFields() output with per-field format validation
 * (`valid`) and pipeline normalisation (`rawValue` -> normalised
 * `value`), driven by the template field metadata.
 */
function enrichExtracted(template, extracted) {
  const meta = new Map(((template && template.fields) || []).map((f) => [f.name, f]));
  const fields = (extracted.fields || []).map((f) => {
    const m = meta.get(f.name) || {};
    const rawValue = f.value || "";
    const normalized = normalizeValue(rawValue, m.normalize);
    return {
      ...f,
      ...(m.labels ? { labels: m.labels } : {}),
      ...(m.lang ? { lang: m.lang } : {}),
      ...(m.validation ? { validation: m.validation } : {}),
      ...(m.confidenceThreshold != null ? { confidenceThreshold: m.confidenceThreshold } : {}),
      ...(m.normalize ? { normalize: m.normalize } : {}),
      rawValue,
      value: normalized.trim(),
      valid: validateValue(normalized, m.validation),
    };
  });
  const values = {};
  for (const f of fields) values[f.name] = f.value;
  return { values, fields };
}

/* ---------------- matcher ---------------- */

function foldDiacritics(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function compileAnchors(anchors) {
  return (anchors || []).map((source) => {
    let original = null;
    let folded = null;
    try { original = new RegExp(source, "iu"); } catch (_) { /* skip bad anchor */ }
    try { folded = new RegExp(foldDiacritics(source), "iu"); } catch (_) { /* keep original only */ }
    return { source, original, folded };
  }).filter((a) => a.original || a.folded);
}

const COMPILED = new Map(CATALOG.map((t) => [t.key, compileAnchors(t.anchors)]));

function getCatalogTemplate(key) {
  return CATALOG.find((t) => t.key === key) || null;
}

/**
 * Rank catalog templates against OCR text.
 * @returns {Array<{key,id,name,names,category,lang,score,matchedAnchors}>}
 *   score = matchedAnchors / totalAnchors (0..1), best first.
 */
function matchTemplates(text, { limit = 5, formTemplatesModule = null } = {}) {
  const body = String(text || "");
  if (!body.trim()) return [];
  const foldedBody = foldDiacritics(body);
  const results = [];
  for (const t of CATALOG) {
    const compiled = COMPILED.get(t.key) || [];
    const matched = [];
    for (const a of compiled) {
      const hit = (a.original && a.original.test(body)) || (a.folded && a.folded.test(foldedBody));
      if (hit) matched.push(a.source);
    }
    if (!matched.length) continue;
    let registryId = null;
    if (formTemplatesModule) {
      const saved = formTemplatesModule.getFormTemplate(t.names.eng) || formTemplatesModule.getFormTemplate(t.key);
      if (saved) registryId = saved.id;
    }
    results.push({
      key: t.key,
      id: registryId,
      name: t.names.eng,
      names: t.names,
      category: t.category,
      lang: t.lang,
      predefined: true,
      score: Math.round((matched.length / compiled.length) * 1000) / 1000,
      matchedAnchors: matched,
    });
  }
  results.sort((a, b) => b.score - a.score || b.matchedAnchors.length - a.matchedAnchors.length);
  return results.slice(0, limit);
}

/* ---------------- seeding ---------------- */

function seedPredefinedTemplates({ formTemplatesModule, zonesModule, logger = console } = {}) {
  if (process.env.SEED_PREDEFINED_TEMPLATES === "false") {
    return { formTemplates: 0, zoneSets: 0, skipped: true };
  }
  let createdTemplates = 0;
  let createdZoneSets = 0;
  for (const t of CATALOG) {
    if (formTemplatesModule && !formTemplatesModule.getFormTemplate(t.names.eng)) {
      try {
        formTemplatesModule.createFormTemplate({
          key: t.key,
          name: t.names.eng,
          names: t.names,
          descriptions: t.descriptions,
          description: t.descriptions.eng,
          lang: t.lang,
          anchors: t.anchors,
          category: t.category,
          predefined: true,
          fields: t.fields,
        }, { allowPredefined: true });
        createdTemplates++;
      } catch (err) {
        logger.warn(`Algerian templates: could not seed form template '${t.key}': ${err.message}`);
      }
    }
    if (zonesModule) {
      const zoneName = `${t.names.eng} zones`;
      if (!zonesModule.getZoneSet(zoneName)) {
        try {
          zonesModule.createZoneSet({
            key: t.key,
            name: zoneName,
            names: t.names,
            description: t.descriptions.eng,
            category: t.category,
            lang: t.lang,
            predefined: true,
            zones: t.fields.map((f) => ({
              name: f.name, page: 1, x: f.box.x, y: f.box.y, width: f.box.width, height: f.box.height,
              ...(f.lang ? { lang: f.lang } : {}),
              ...(f.labels ? { labels: f.labels } : {}),
              ...(f.validation ? { validation: f.validation } : {}),
              ...(f.normalize ? { normalize: f.normalize } : {}),
            })),
          }, { allowPredefined: true });
          createdZoneSets++;
        } catch (err) {
          logger.warn(`Algerian templates: could not seed zone set '${t.key}': ${err.message}`);
        }
      }
    }
  }
  if (createdTemplates || createdZoneSets) {
    logger.log(`Algerian templates: seeded ${createdTemplates} form template(s), ${createdZoneSets} zone set(s) (predefined, read-only).`);
  }
  return { formTemplates: createdTemplates, zoneSets: createdZoneSets, skipped: false };
}

module.exports = {
  CATALOG,
  CATALOG_PATH,
  VALIDATION_PATTERNS,
  getCatalogTemplate,
  matchTemplates,
  validateValue,
  isValidDateDz,
  normalizeValue,
  enrichExtracted,
  seedPredefinedTemplates,
  foldDiacritics,
};
