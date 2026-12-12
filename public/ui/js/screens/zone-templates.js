/**
 * Zone Templates screen — manage named OCR zone sets.
 * Uses /api/v1/ocr/zone-sets (list/create/update/delete). A zone set is
 * applied to any image upload by passing its name or id as the
 * `zoneSet` field of POST /ocr. Coordinates are relative (0..1).
 */
(function (global) {
  "use strict";

  const state = { zoneSets: [], error: null };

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
      </div>`;

    root.querySelector("#zsSaveBtn").addEventListener("click", saveZoneSet);
    root.querySelectorAll("[data-zs-delete]").forEach((btn) => {
      btn.addEventListener("click", () => deleteZoneSet(btn.dataset.zsDelete));
    });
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
                <td>${escapeHtml(s.name)}</td>
                <td>${escapeHtml(s.description || "—")}</td>
                <td>${(s.zones || []).length}</td>
                <td>${escapeHtml(s.updatedAt || "—")}</td>
                <td><button class="btn sm danger" data-zs-delete="${escapeHtml(s.id)}">Delete</button></td>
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

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  global.SCREENS = global.SCREENS || {};
  global.SCREENS["zone-templates"] = { load, render, state };
})(typeof window !== "undefined" ? window : globalThis);
