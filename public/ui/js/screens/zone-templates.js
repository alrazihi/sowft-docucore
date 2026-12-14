/**
 * Zone Templates screen — manage named OCR zone sets.
 * Uses /api/v1/ocr/zone-sets (list/create/update/delete). A zone set is
 * applied to any image upload by passing its name or id as the
 * `zoneSet` field of POST /ocr. Coordinates are relative (0..1).
 */
(function (global) {
  "use strict";

  const state = { zoneSets: [], error: null, formTemplates: [], paddle: null, proposal: null, ftError: null, ftResults: null, matchResults: null, matchError: null };

  async function load() {
    const root = document.getElementById("screen-root");
    if (!root) return;

    let fetchError = null;
    try {
      const res = await global.API.get("/api/v1/ocr/zone-sets");
      state.zoneSets = res.zoneSets || [];
    } catch (err) {
      fetchError = err;
      state.zoneSets = [];
    }

    if (fetchError) {
      root.innerHTML = `
        <div class="alert error">
          <strong>Failed to load zone sets:</strong> ${escapeHtml(fetchError.message || "request failed")}
        </div>`;
      return;
    }

    // Form templates + PaddleOCR status (best-effort; zone sets above are primary).
    try {
      const tplRes = await global.API.get("/api/v1/form-templates");
      state.formTemplates = tplRes.templates || [];
    } catch (err) {
      state.formTemplates = [];
    }
    try {
      state.paddle = await global.API.get("/api/v1/paddle/status");
    } catch (err) {
      state.paddle = { available: false, error: err.message };
    }

    root.innerHTML = `
      <div class="card">
        <div class="card-header"><h5 class="mb-0">Zone Templates</h5></div>
        <div class="card-body">
          <p class="small text-muted">Saved zone rectangles reapplied to similar documents via the <code>zoneSet</code> field of <code>POST /ocr</code>. Coordinates are relative (0..1 of image width/height).</p>
          <div id="zsError">${state.error ? `<div class="alert error">${escapeHtml(state.error)}</div>` : ""}</div>
          <div id="zsList">${renderList()}</div>

          <h6 class="mt-3">Create zone set</h6>
          <div class="mb-2">
            <label class="label">Name
              <input class="input" id="zsName" type="text" placeholder="e.g. invoice-halves">
            </label>
          </div>
          <div class="mb-2">
            <label class="label">Description
              <input class="input" id="zsDesc" type="text" placeholder="Optional">
            </label>
          </div>
          <div class="mb-2">
            <label class="label">Zones (JSON array of {name,x,y,width,height,lang?})</label>
            <textarea class="textarea mono" id="zsZones" rows="5">[
  {"name": "header", "x": 0, "y": 0, "width": 1, "height": 0.2},
  {"name": "body", "x": 0, "y": 0.25, "width": 1, "height": 0.55},
  {"name": "totals", "x": 0.5, "y": 0.85, "width": 0.5, "height": 0.15}
]</textarea>
          </div>
          <button class="btn primary" id="zsSaveBtn">Save zone set</button>
        </div>
      </div>

      <div class="card mt-3">
        <div class="card-header"><h5 class="mb-0">Form Templates (PaddleOCR)</h5></div>
        <div class="card-body">
          <p class="small text-muted">Upload a sample form: PaddleOCR detects the text boxes and proposes named extraction fields (label/value pairs). Save the proposal as a template, then extract the same fields from similar documents with <code>POST /ocr/form-extract</code>.</p>
          <div id="ftPaddleStatus">${renderPaddleStatus()}</div>
          <div id="ftError">${state.ftError ? `<div class="alert error">${escapeHtml(state.ftError)}</div>` : ""}</div>

          <h6>1 · Detect fields from a sample document</h6>
          <div class="mb-2">
            <label class="label">Sample image
              <input class="input" id="ftDetectFile" type="file" accept=".png,.jpg,.jpeg,.tiff,.bmp" capture="environment">
            </label>
          </div>
          <div class="mb-2">
            <label class="label">Language
              <select class="input" id="ftLang">
                <option value="eng">English</option>
                <option value="fra">Français</option>
                <option value="ara">العربية</option>
              </select>
            </label>
          </div>
          <button class="btn primary" id="ftDetectBtn">Detect fields with PaddleOCR</button>
          <div id="ftProposal" class="mt-2">${renderProposal()}</div>

          <h6 class="mt-3">2 · Saved form templates</h6>
          <div id="ftList">${renderFormList()}</div>

          <h6 class="mt-3">3 · Match a predefined Algerian template</h6>
          <p class="small text-muted">Paste OCR text (Arabic, French, English, or bilingual AR-FR): the predefined Algerian templates seeded from <code>config/algerian-templates.json</code> are ranked by their trilingual anchor keywords.</p>
          <div class="mb-2">
            <label class="label">OCR text
              <textarea class="textarea mono" id="ftMatchText" rows="3" placeholder="e.g. بطاقة التعريف الوطنية البيومترية — Carte d'identité nationale …"></textarea>
            </label>
          </div>
          <button class="btn primary" id="ftMatchBtn">Match template</button>
          <div id="ftMatchResults" class="mt-2">${renderMatchResults()}</div>

          <h6 class="mt-3">4 · Extract values with a template</h6>
          <div class="mb-2">
            <label class="label">Document image
              <input class="input" id="ftExtractFile" type="file" accept=".png,.jpg,.jpeg,.tiff,.bmp" capture="environment">
            </label>
          </div>
          <div class="mb-2">
            <label class="label">Template
              <select class="input" id="ftExtractTemplate">${renderTemplateOptions()}</select>
            </label>
          </div>
          <button class="btn primary" id="ftExtractBtn">Extract fields</button>
          <div id="ftResults" class="mt-2">${renderExtractResults()}</div>
        </div>
      </div>`;

    root.querySelector("#zsSaveBtn").addEventListener("click", saveZoneSet);
    root.querySelectorAll("[data-zs-delete]").forEach((btn) => {
      btn.addEventListener("click", () => deleteZoneSet(btn.dataset.zsDelete));
    });
    root.querySelector("#ftDetectBtn").addEventListener("click", detectFormTemplate);
    root.querySelector("#ftExtractBtn").addEventListener("click", extractWithTemplate);
    const matchBtn = root.querySelector("#ftMatchBtn");
    if (matchBtn) matchBtn.addEventListener("click", matchTemplate);
    root.querySelectorAll("[data-ft-delete]").forEach((btn) => {
      btn.addEventListener("click", () => deleteFormTemplate(btn.dataset.ftDelete));
    });
    const saveBtn = root.querySelector("#ftSaveProposalBtn");
    if (saveBtn) saveBtn.addEventListener("click", saveFormProposal);
  }

  function renderList() {
    if (!state.zoneSets.length) {
      return `<div class="alert unavailable"><strong>No zone sets saved</strong><p>Create one below, or detect zones in OCR Studio and save them here.</p></div>`;
    }
    return `
      <div class="table-responsive">
        <table class="table table-sm">
          <thead><tr><th>Name</th><th>Description</th><th>Zones</th><th>Updated</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.zoneSets.map((s) => `
              <tr>
                <td>${escapeHtml(s.name)} ${s.predefined ? `<span class="badge info">Predefined</span>` : ""}${s.names && s.names.ara ? `<div class="small text-muted">${escapeHtml(s.names.ara)}</div>` : ""}</td>
                <td>${escapeHtml(s.description || "—")}${s.category ? `<div class="small text-muted">${escapeHtml(s.category)}</div>` : ""}</td>
                <td>${(s.zones || []).length}</td>
                <td>${escapeHtml(s.updatedAt || "—")}</td>
                <td>${s.predefined ? `<span class="small text-muted">Read-only</span>` : `<button class="btn sm danger" data-zs-delete="${escapeHtml(s.id)}">Delete</button>`}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }

  async function saveZoneSet() {
    const name = document.getElementById("zsName").value.trim();
    const description = document.getElementById("zsDesc").value.trim();
    const zonesText = document.getElementById("zsZones").value;
    state.error = null;
    let zones;
    try {
      zones = JSON.parse(zonesText);
    } catch (err) {
      state.error = "Zones JSON is invalid: " + err.message;
      render();
      return;
    }
    try {
      await global.API.postJson("/api/v1/ocr/zone-sets", { name, zones, description });
      if (global.DS && global.DS.toast) global.DS.toast({ type: "success", message: "Zone set saved" });
      await load();
    } catch (err) {
      state.error = err.message || "Failed to save zone set";
      render();
    }
  }

  function render() {
    const root = document.getElementById("screen-root");
    if (!root) return;
    const errEl = document.getElementById("zsError");
    if (errEl) errEl.innerHTML = state.error ? `<div class="alert error">${escapeHtml(state.error)}</div>` : "";
    const listEl = document.getElementById("zsList");
    if (listEl) {
      listEl.innerHTML = renderList();
      listEl.querySelectorAll("[data-zs-delete]").forEach((btn) => {
        btn.addEventListener("click", () => deleteZoneSet(btn.dataset.zsDelete));
      });
    }
  }

  async function deleteZoneSet(id) {
    try {
      await global.API.delete(`/api/v1/ocr/zone-sets/${encodeURIComponent(id)}`);
      if (global.DS && global.DS.toast) global.DS.toast({ type: "success", message: "Zone set deleted" });
      await load();
    } catch (err) {
      state.error = err.message || "Failed to delete zone set";
      render();
    }
  }

  /* ---------------- Form templates (PaddleOCR) ---------------- */

  function renderPaddleStatus() {
    const p = state.paddle;
    if (!p) return "";
    if (p.available) {
      return `<div class="alert unavailable"><strong>PaddleOCR ready</strong> — version ${escapeHtml(p.version || "?")} via <code>${escapeHtml(p.python || "python")}</code>.</div>`;
    }
    return `<div class="alert error"><strong>PaddleOCR not installed</strong> for <code>${escapeHtml(p.python || "python")}</code>. The rest of the service works normally; run <code>pip install -r scripts/requirements-paddle.txt</code> to enable template detection.</div>`;
  }

  function renderProposal() {
    const proposal = state.proposal;
    if (!proposal) return "";
    const fields = proposal.fields || [];
    if (!fields.length) return `<div class="alert unavailable">No fields detected — try a clearer sample image.</div>`;
    return `
      <div class="table-responsive">
        <table class="table table-sm">
          <thead><tr><th>Field</th><th>Label</th><th>Sample value</th><th>Conf.</th></tr></thead>
          <tbody>
            ${fields.map((f) => `
              <tr>
                <td><code>${escapeHtml(f.name)}</code></td>
                <td>${escapeHtml(f.label || "—")}</td>
                <td>${escapeHtml(f.sampleValue || "—")}</td>
                <td>${escapeHtml(f.confidence == null ? "—" : f.confidence)}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
      <div class="mb-2">
        <label class="label">Template name
          <input class="input" id="ftTemplateName" type="text" placeholder="e.g. invoice-form">
        </label>
      </div>
      <button class="btn primary" id="ftSaveProposalBtn">Save template</button>`;
  }

  function renderFormList() {
    if (!state.formTemplates.length) {
      return `<div class="alert unavailable">No form templates saved yet. Detect fields from a sample above to create one.</div>`;
    }
    return `
      <div class="table-responsive">
        <table class="table table-sm">
          <thead><tr><th>Name</th><th>Category</th><th>Fields</th><th>Source</th><th>Updated</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.formTemplates.map((t) => `
              <tr>
                <td>${escapeHtml(t.name)} ${t.predefined ? `<span class="badge info">Predefined</span>` : ""}${t.names && t.names.ara ? `<div class="small text-muted">${escapeHtml(t.names.ara)}</div>` : ""}</td>
                <td>${escapeHtml(t.category || "—")}</td>
                <td>${(t.fields || []).length}</td>
                <td>${escapeHtml((t.source && t.source.engine) || "manual")}</td>
                <td>${escapeHtml(t.updatedAt || "—")}</td>
                <td>${t.predefined ? `<span class="small text-muted">Read-only</span>` : `<button class="btn sm danger" data-ft-delete="${escapeHtml(t.id)}">Delete</button>`}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }

  function renderTemplateOptions() {
    if (!state.formTemplates.length) return `<option value="">— none saved —</option>`;
    return state.formTemplates
      .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}${t.predefined ? " (predefined)" : ""}${t.category ? ` — ${escapeHtml(t.category)}` : ""}</option>`)
      .join("");
  }

  function renderMatchResults() {
    if (state.matchError) return `<div class="alert error">${escapeHtml(state.matchError)}</div>`;
    const matches = state.matchResults;
    if (!matches) return "";
    if (!matches.length) return `<div class="alert unavailable">No predefined template matched that text.</div>`;
    const rows = matches
      .map((m) => `<tr><td>${escapeHtml(m.name)}${m.names && m.names.ara ? `<div class="small text-muted">${escapeHtml(m.names.ara)}</div>` : ""}</td><td>${escapeHtml(m.category || "—")}</td><td>${escapeHtml(m.lang || "—")}</td><td>${escapeHtml(Math.round((m.score || 0) * 100))}%</td><td>${escapeHtml((m.matchedAnchors || []).length)}</td></tr>`)
      .join("");
    return `
      <div class="table-responsive">
        <table class="table table-sm">
          <thead><tr><th>Template</th><th>Category</th><th>Lang</th><th>Score</th><th>Anchors</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  async function matchTemplate() {
    const textEl = document.getElementById("ftMatchText");
    const text = textEl ? textEl.value : "";
    state.matchError = null;
    state.matchResults = null;
    if (!text.trim()) {
      state.matchError = "Paste some OCR text first.";
      await load();
      return;
    }
    try {
      const res = await global.API.postJson("/api/v1/form-templates/match", { text });
      state.matchResults = res.matches || [];
    } catch (err) {
      state.matchError = err.message || "Matching failed";
    }
    await load();
    // load() re-renders from state; restore the typed text for another try.
    const restored = document.getElementById("ftMatchText");
    if (restored) restored.value = text;
  }

  function renderExtractResults() {
    const res = state.ftResults;
    if (!res) return "";
    const rows = (res.fields || [])
      .map((f) => `<tr><td><code>${escapeHtml(f.name)}</code></td><td>${escapeHtml(f.value || "—")}</td><td>${escapeHtml(f.found ? f.confidence : "—")}</td><td>${f.valid === true ? "✓" : f.valid === false ? "✗" : "—"}</td></tr>`)
      .join("");
    return `
      <div class="table-responsive">
        <table class="table table-sm">
          <thead><tr><th>Field</th><th>Value</th><th>Conf.</th><th>Valid</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  async function detectFormTemplate() {
    const fileInput = document.getElementById("ftDetectFile");
    const file = fileInput && fileInput.files && fileInput.files[0];
    state.ftError = null;
    state.proposal = null;
    if (!file) {
      state.ftError = "Choose a sample document image first.";
      await load();
      return;
    }
    const form = new FormData();
    form.append("file", file);
    form.append("lang", document.getElementById("ftLang").value);
    try {
      const res = await global.API.postForm("/api/v1/form-templates/detect", form);
      state.proposal = res.proposal;
      if (global.DS && global.DS.toast) global.DS.toast({ type: "success", message: `${(res.proposal.fields || []).length} fields detected` });
    } catch (err) {
      state.ftError = err.message || "Detection failed";
    }
    await load();
  }

  async function saveFormProposal() {
    const nameEl = document.getElementById("ftTemplateName");
    const name = nameEl ? nameEl.value.trim() : "";
    if (!name) {
      state.ftError = "Give the template a name before saving.";
      await load();
      return;
    }
    try {
      await global.API.postJson("/api/v1/form-templates", { name, proposal: state.proposal });
      state.proposal = null;
      state.ftError = null;
      if (global.DS && global.DS.toast) global.DS.toast({ type: "success", message: "Form template saved" });
    } catch (err) {
      state.ftError = err.message || "Failed to save form template";
    }
    await load();
  }

  async function deleteFormTemplate(id) {
    try {
      await global.API.delete(`/api/v1/form-templates/${encodeURIComponent(id)}`);
      if (global.DS && global.DS.toast) global.DS.toast({ type: "success", message: "Form template deleted" });
    } catch (err) {
      state.ftError = err.message || "Failed to delete form template";
    }
    await load();
  }

  async function extractWithTemplate() {
    const fileInput = document.getElementById("ftExtractFile");
    const file = fileInput && fileInput.files && fileInput.files[0];
    const templateId = document.getElementById("ftExtractTemplate").value;
    state.ftError = null;
    if (!file || !templateId) {
      state.ftError = "Choose a document image and a saved template.";
      await load();
      return;
    }
    const form = new FormData();
    form.append("file", file);
    form.append("templateId", templateId);
    form.append("lang", document.getElementById("ftLang").value);
    try {
      state.ftResults = await global.API.postForm("/ocr/form-extract", form);
    } catch (err) {
      state.ftError = err.message || "Extraction failed";
      state.ftResults = null;
    }
    await load();
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  global.SCREENS = global.SCREENS || {};
  global.SCREENS["zone-templates"] = { load, render, state };
})(typeof window !== "undefined" ? window : globalThis);
