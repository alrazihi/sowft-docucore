/**
 * Named OCR zone sets (templates) plus zone validation and cropping.
 *
 * A zone is a rectangle expressed in coordinates relative to the image
 * size: { name, page, x, y, width, height, lang? } with x/y/width/height
 * in [0,1]. Zone sets are held in memory (same lifecycle as pipeline
 * definitions in the automation router); they can be saved once and
 * reapplied to every similar document via POST /ocr { zoneSet }.
 */
const sharp = require("sharp");
const { detectTextZones } = require("./zone-detect");

function validateZone(zone, index) {
  const label = `zones[${index}]`;
  if (!zone || typeof zone !== "object") throw new Error(`${label} must be an object`);
  const num = (v, field) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${label}.${field} must be a number`);
    return n;
  };
  const x = num(zone.x, "x");
  const y = num(zone.y, "y");
  const width = num(zone.width, "width");
  const height = num(zone.height, "height");
  if (x < 0 || x > 1) throw new Error(`${label}.x must be between 0 and 1`);
  if (y < 0 || y > 1) throw new Error(`${label}.y must be between 0 and 1`);
  if (!(width > 0) || width > 1) throw new Error(`${label}.width must be between 0 and 1`);
  if (!(height > 0) || height > 1) throw new Error(`${label}.height must be between 0 and 1`);
  if (x + width > 1.0001) throw new Error(`${label} extends beyond the right edge (x + width > 1)`);
  if (y + height > 1.0001) throw new Error(`${label} extends beyond the bottom edge (y + height > 1)`);
  const page = zone.page == null ? 1 : Number(zone.page);
  if (!Number.isInteger(page) || page < 1) throw new Error(`${label}.page must be a positive integer`);
  return {
    name: typeof zone.name === "string" && zone.name.trim() ? zone.name.trim() : `zone_${index + 1}`,
    page,
    x,
    y,
    width,
    height,
    ...(zone.lang ? { lang: String(zone.lang) } : {}),
    ...(zone.labels && typeof zone.labels === "object" ? { labels: zone.labels } : {}),
    ...(typeof zone.validation === "string" && zone.validation ? { validation: zone.validation } : {}),
    ...(zone.normalize === "arabic" || zone.normalize === "french" ? { normalize: zone.normalize } : {}),
  };
}

function validateZones(zones) {
  if (!Array.isArray(zones) || zones.length === 0) throw new Error("zones must be a non-empty array");
  if (zones.length > 50) throw new Error("zones must contain at most 50 entries");
  return zones.map((z, i) => validateZone(z, i));
}

const zoneSets = new Map();
let counter = 0;

function readOnlyError(set) {
  const err = new Error(`Predefined zone set '${set.name}' is read-only`);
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

function findByName(name) {
  const lower = String(name).toLowerCase();
  for (const set of zoneSets.values()) {
    if (set.name.toLowerCase() === lower) return set;
  }
  return null;
}

function createZoneSet({ name, zones, description, names, category, lang, key, predefined } = {}, opts = {}) {
  if (typeof name !== "string" || !name.trim()) throw new Error("name is required");
  if (findByName(name)) throw new Error(`Zone set '${name}' already exists`);
  const validated = validateZones(zones);
  const cleanNames = sanitizeLocalized(names);
  const isPredefined = predefined === true && opts.allowPredefined === true;
  const now = new Date().toISOString();
  const set = {
    id: `zs_${++counter}`,
    ...(key ? { key: String(key) } : {}),
    name: name.trim(),
    ...(cleanNames ? { names: cleanNames } : {}),
    description: typeof description === "string" ? description : "",
    ...(category ? { category: String(category) } : {}),
    ...(lang ? { lang: String(lang) } : {}),
    predefined: isPredefined,
    zones: validated,
    createdAt: now,
    updatedAt: now,
  };
  zoneSets.set(set.id, set);
  return set;
}

function listZoneSets() {
  return [...zoneSets.values()];
}

function getZoneSet(idOrName) {
  if (zoneSets.has(idOrName)) return zoneSets.get(idOrName);
  return findByName(idOrName);
}

function updateZoneSet(idOrName, patch = {}) {
  const set = getZoneSet(idOrName);
  if (!set) return null;
  if (set.predefined) throw readOnlyError(set);
  if (patch.name !== undefined) {
    if (typeof patch.name !== "string" || !patch.name.trim()) throw new Error("name is required");
    const clash = findByName(patch.name);
    if (clash && clash.id !== set.id) throw new Error(`Zone set '${patch.name}' already exists`);
    set.name = patch.name.trim();
  }
  if (patch.zones !== undefined) set.zones = validateZones(patch.zones);
  if (patch.description !== undefined) set.description = String(patch.description);
  if (patch.names !== undefined) set.names = sanitizeLocalized(patch.names) || undefined;
  if (patch.category !== undefined) set.category = patch.category ? String(patch.category) : undefined;
  if (patch.lang !== undefined) set.lang = patch.lang ? String(patch.lang) : undefined;
  set.updatedAt = new Date().toISOString();
  return set;
}

function deleteZoneSet(idOrName) {
  const set = getZoneSet(idOrName);
  if (!set) return false;
  if (set.predefined) throw readOnlyError(set);
  zoneSets.delete(set.id);
  return true;
}

function clearZoneSets() {
  zoneSets.clear();
  counter = 0;
}

/** Crop one relative zone out of a raster image buffer. */
async function cropZone(buffer, zone) {
  const meta = await sharp(buffer).metadata();
  if (!meta.width || !meta.height) throw new Error("Could not read image dimensions");
  const left = Math.max(0, Math.min(meta.width - 1, Math.floor(zone.x * meta.width)));
  const top = Math.max(0, Math.min(meta.height - 1, Math.floor(zone.y * meta.height)));
  const width = Math.max(1, Math.min(meta.width - left, Math.round(zone.width * meta.width)));
  const height = Math.max(1, Math.min(meta.height - top, Math.round(zone.height * meta.height)));
  return sharp(buffer).extract({ left, top, width, height }).png().toBuffer();
}

/**
 * Resolve the effective zone list for an OCR request.
 * Priority: inline zones > named zone set > auto-detection.
 */
async function resolveZones(buffer, { zones, zoneSet, auto } = {}) {
  if (Array.isArray(zones) && zones.length) return validateZones(zones);
  if (zoneSet) {
    const set = getZoneSet(zoneSet);
    if (!set) {
      const err = new Error(`Zone set '${zoneSet}' not found`);
      err.status = 404;
      throw err;
    }
    return set.zones;
  }
  if (auto) {
    const { zones: detected } = await detectTextZones(buffer);
    return detected;
  }
  return [];
}

module.exports = {
  validateZone,
  validateZones,
  createZoneSet,
  listZoneSets,
  getZoneSet,
  updateZoneSet,
  deleteZoneSet,
  clearZoneSets,
  cropZone,
  resolveZones,
};
