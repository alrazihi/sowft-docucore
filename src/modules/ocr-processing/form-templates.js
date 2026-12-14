/**
 * Saved form-extraction templates (in-memory registry, same lifecycle
 * as zone sets in zones.js).
 *
 * A template is a named set of fields, each with a rectangle in
 * coordinates relative to the page size ({x, y, width, height} in
 * [0,1]) — typically proposed by PaddleOCR detection on a sample
 * document (see paddle.js) and then applied to similar documents.
 */
function validateField(field, index) {
  const label = `fields[${index}]`;
  if (!field || typeof field !== "object") throw new Error(`${label} must be an object`);
  if (typeof field.name !== "string" || !field.name.trim()) throw new Error(`${label}.name is required`);
  const box = field.box && typeof field.box === "object" ? field.box : field;
  const num = (v, f) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${label}.${f} must be a number`);
    return n;
  };
  const x = num(box.x, "x");
  const y = num(box.y, "y");
  const width = num(box.width, "width");
  const height = num(box.height, "height");
  if (x < 0 || x > 1) throw new Error(`${label}.x must be between 0 and 1`);
  if (y < 0 || y > 1) throw new Error(`${label}.y must be between 0 and 1`);
  if (!(width > 0) || width > 1) throw new Error(`${label}.width must be between 0 and 1`);
  if (!(height > 0) || height > 1) throw new Error(`${label}.height must be between 0 and 1`);
  if (x + width > 1.0001) throw new Error(`${label} extends beyond the right edge (x + width > 1)`);
  if (y + height > 1.0001) throw new Error(`${label} extends beyond the bottom edge (y + height > 1)`);
  const labels = {};
  if (field.labels && typeof field.labels === "object") {
    for (const loc of ["eng", "fra", "ara"]) {
      if (typeof field.labels[loc] === "string" && field.labels[loc].trim()) labels[loc] = field.labels[loc].trim();
    }
  }
  const normalize = field.normalize === "arabic" || field.normalize === "french" ? field.normalize : null;
  const confidenceThreshold = field.confidenceThreshold != null && field.confidenceThreshold !== "" && Number.isFinite(Number(field.confidenceThreshold))
    ? Math.min(100, Math.max(0, Number(field.confidenceThreshold)))
    : null;
  return {
    name: field.name.trim(),
    ...(field.label ? { label: String(field.label) } : labels.fra ? { label: labels.fra } : labels.eng ? { label: labels.eng } : {}),
    ...(Object.keys(labels).length ? { labels } : {}),
    box: { x, y, width, height },
    ...(field.lang ? { lang: String(field.lang) } : {}),
    ...(typeof field.validation === "string" && field.validation ? { validation: field.validation } : {}),
    ...(confidenceThreshold != null ? { confidenceThreshold } : {}),
    ...(normalize ? { normalize } : {}),
  };
}

function validateFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) throw new Error("fields must be a non-empty array");
  if (fields.length > 50) throw new Error("fields must contain at most 50 entries");
  const validated = fields.map((f, i) => validateField(f, i));
  const seen = new Set();
  for (const f of validated) {
    if (seen.has(f.name)) throw new Error(`Duplicate field name '${f.name}'`);
    seen.add(f.name);
  }
  return validated;
}

const templates = new Map();
let counter = 0;

function readOnlyError(template) {
  const err = new Error(`Predefined form template '${template.name}' is read-only`);
  err.status = 403;
  return err;
}

function sanitizeLocalized(value) {
  if (!value || typeof value !== "object") return null;
  const out = {};
  for (const loc of ["eng", "fra", "ara"]) {
    if (typeof value[loc] === "string" && value[loc].trim()) out[loc] = value[loc].trim();
  }
  return Object.keys(out).length ? out : null;
}

function validateAnchors(anchors) {
  if (anchors === undefined) return undefined;
  if (!Array.isArray(anchors) || anchors.length === 0) throw new Error("anchors must be a non-empty array of regex strings");
  if (anchors.length > 20) throw new Error("anchors must contain at most 20 entries");
  return anchors.map((a, i) => {
    if (typeof a !== "string" || !a.trim()) throw new Error(`anchors[${i}] must be a non-empty string`);
    try { new RegExp(a, "iu"); } catch (e) { throw new Error(`anchors[${i}] is not a valid regex: ${e.message}`); }
    return a;
  });
}

function findByName(name) {
  const lower = String(name).toLowerCase();
  for (const t of templates.values()) {
    if (t.name.toLowerCase() === lower) return t;
  }
  return null;
}

function createFormTemplate({ name, fields, description, lang, names, descriptions, anchors, category, key, predefined } = {}, opts = {}) {
  if (typeof name !== "string" || !name.trim()) throw new Error("name is required");
  if (findByName(name)) throw new Error(`Form template '${name}' already exists`);
  const validated = validateFields(fields);
  const cleanNames = sanitizeLocalized(names);
  const cleanDescriptions = sanitizeLocalized(descriptions);
  const cleanAnchors = validateAnchors(anchors);
  const isPredefined = predefined === true && opts.allowPredefined === true;
  const now = new Date().toISOString();
  const template = {
    id: `ft_${++counter}`,
    ...(key ? { key: String(key) } : {}),
    name: name.trim(),
    ...(cleanNames ? { names: cleanNames } : {}),
    description: typeof description === "string" ? description : (cleanDescriptions && cleanDescriptions.eng) || "",
    ...(cleanDescriptions ? { descriptions: cleanDescriptions } : {}),
    ...(lang ? { lang: String(lang) } : {}),
    ...(category ? { category: String(category) } : {}),
    ...(cleanAnchors ? { anchors: cleanAnchors } : {}),
    predefined: isPredefined,
    source: isPredefined ? { engine: "predefined", catalog: "algerian" } : { engine: "manual" },
    fields: validated,
    createdAt: now,
    updatedAt: now,
  };
  templates.set(template.id, template);
  return template;
}

/** Create from a buildFormTemplate() proposal, keeping its provenance. */
function createFormTemplateFromProposal({ name, proposal, description, lang } = {}) {
  if (!proposal || !Array.isArray(proposal.fields)) throw new Error("proposal.fields is required");
  const template = createFormTemplate({
    name: name || "Untitled form template",
    fields: proposal.fields.map((f) => ({
      name: f.name,
      label: f.label,
      box: f.box,
      ...(lang ? { lang } : {}),
    })),
    description,
    lang,
  });
  template.source = proposal.source || { engine: "paddleocr" };
  return template;
}

function listFormTemplates() {
  return [...templates.values()];
}

function getFormTemplate(idOrName) {
  if (templates.has(idOrName)) return templates.get(idOrName);
  return findByName(idOrName);
}

function updateFormTemplate(idOrName, patch = {}) {
  const template = getFormTemplate(idOrName);
  if (!template) return null;
  if (template.predefined) throw readOnlyError(template);
  if (patch.name !== undefined) {
    if (typeof patch.name !== "string" || !patch.name.trim()) throw new Error("name is required");
    const clash = findByName(patch.name);
    if (clash && clash.id !== template.id) throw new Error(`Form template '${patch.name}' already exists`);
    template.name = patch.name.trim();
  }
  if (patch.fields !== undefined) template.fields = validateFields(patch.fields);
  if (patch.description !== undefined) template.description = String(patch.description);
  if (patch.lang !== undefined) template.lang = patch.lang ? String(patch.lang) : undefined;
  if (patch.names !== undefined) template.names = sanitizeLocalized(patch.names) || undefined;
  if (patch.descriptions !== undefined) template.descriptions = sanitizeLocalized(patch.descriptions) || undefined;
  if (patch.anchors !== undefined) template.anchors = validateAnchors(patch.anchors);
  if (patch.category !== undefined) template.category = patch.category ? String(patch.category) : undefined;
  template.updatedAt = new Date().toISOString();
  return template;
}

function deleteFormTemplate(idOrName) {
  const template = getFormTemplate(idOrName);
  if (!template) return false;
  if (template.predefined) throw readOnlyError(template);
  templates.delete(template.id);
  return true;
}

function clearFormTemplates() {
  templates.clear();
  counter = 0;
}

module.exports = {
  validateField,
  validateFields,
  validateAnchors,
  createFormTemplate,
  createFormTemplateFromProposal,
  listFormTemplates,
  getFormTemplate,
  updateFormTemplate,
  deleteFormTemplate,
  clearFormTemplates,
};
