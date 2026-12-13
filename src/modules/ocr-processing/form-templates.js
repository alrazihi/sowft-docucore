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
  return {
    name: field.name.trim(),
    ...(field.label ? { label: String(field.label) } : {}),
    box: { x, y, width, height },
    ...(field.lang ? { lang: String(field.lang) } : {}),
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

function findByName(name) {
  const lower = String(name).toLowerCase();
  for (const t of templates.values()) {
    if (t.name.toLowerCase() === lower) return t;
  }
  return null;
}

function createFormTemplate({ name, fields, description, lang } = {}) {
  if (typeof name !== "string" || !name.trim()) throw new Error("name is required");
  if (findByName(name)) throw new Error(`Form template '${name}' already exists`);
  const validated = validateFields(fields);
  const now = new Date().toISOString();
  const template = {
    id: `ft_${++counter}`,
    name: name.trim(),
    description: typeof description === "string" ? description : "",
    ...(lang ? { lang: String(lang) } : {}),
    source: { engine: "manual" },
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
  if (patch.name !== undefined) {
    if (typeof patch.name !== "string" || !patch.name.trim()) throw new Error("name is required");
    const clash = findByName(patch.name);
    if (clash && clash.id !== template.id) throw new Error(`Form template '${patch.name}' already exists`);
    template.name = patch.name.trim();
  }
  if (patch.fields !== undefined) template.fields = validateFields(patch.fields);
  if (patch.description !== undefined) template.description = String(patch.description);
  if (patch.lang !== undefined) template.lang = patch.lang ? String(patch.lang) : undefined;
  template.updatedAt = new Date().toISOString();
  return template;
}

function deleteFormTemplate(idOrName) {
  const template = getFormTemplate(idOrName);
  if (!template) return false;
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
  createFormTemplate,
  createFormTemplateFromProposal,
  listFormTemplates,
  getFormTemplate,
  updateFormTemplate,
  deleteFormTemplate,
  clearFormTemplates,
};
