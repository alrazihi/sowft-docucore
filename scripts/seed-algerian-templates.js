/**
 * Seed the predefined Algerian document templates into the in-memory
 * form-template and zone-set registries.
 *
 * The registries are in-memory (same lifecycle as zone sets), so this
 * script is mainly a CLI check/smoke tool: it loads
 * config/algerian-templates.json, seeds both registries idempotently,
 * and prints what was created. The running server seeds automatically
 * at startup (disable with SEED_PREDEFINED_TEMPLATES=false).
 *
 * Usage: node scripts/seed-algerian-templates.js [--json]
 */
const formTemplatesModule = require("../src/modules/ocr-processing/form-templates");
const zonesModule = require("../src/modules/ocr-processing/zones");
const algerian = require("../src/modules/ocr-processing/algerian-templates");

const result = algerian.seedPredefinedTemplates({ formTemplatesModule, zonesModule });
const templates = formTemplatesModule.listFormTemplates();
const zoneSets = zonesModule.listZoneSets();

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({
    seeded: result,
    catalog: algerian.CATALOG.length,
    formTemplates: templates.map((t) => ({ id: t.id, key: t.key, name: t.name, category: t.category, predefined: t.predefined, fields: t.fields.length })),
    zoneSets: zoneSets.map((s) => ({ id: s.id, key: s.key, name: s.name, category: s.category, predefined: s.predefined, zones: s.zones.length })),
  }, null, 2));
} else {
  console.log(`Algerian templates: catalog=${algerian.CATALOG.length} seededFormTemplates=${result.formTemplates} seededZoneSets=${result.zoneSets} skipped=${result.skipped}`);
  for (const t of templates) {
    console.log(`  form ${t.id} [${t.category}] ${t.name} — ${t.fields.length} fields`);
  }
  for (const s of zoneSets) {
    console.log(`  zone ${s.id} [${s.category}] ${s.name} — ${s.zones.length} zones`);
  }
}
