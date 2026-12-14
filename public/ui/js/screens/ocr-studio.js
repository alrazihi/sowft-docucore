/**
 * OCR Studio 2.0 — three-panel document workspace.
 * LEFT: Document info, pages, processing details.
 * CENTER: Original document preview (image/PDF), zoom/rotate/fit controls.
 * RIGHT: Extracted text, language/confidence, editable text, copy/export, text tools.
 * Uses real backend endpoints: /text/arabic/analyze, /text/french/analyze,
 * /ocr (with pre/post-processing options and zones), /ocr/zones/detect.
 * Zone overlays use relative (%) coordinates on raster images.
 * Edits are local only (no correction endpoint).
 */
(function (global) {
  "use strict";

  const UIStore = global.UIStore || { getLastFile: () => null, getLastResult: () => null, getLastExtractedText: () => "", getLastLanguage: () => null, getLastConfidence: () => null };
  const API = global.API || { postText: () => Promise.reject(new Error("API not loaded")) };
  const DS = global.DS || { toast: () => {} };

  const state = {
    page: 0,
    zoom: 1,
    rotation: 0,
    previewObjectUrl: null,
    isPdf: false,
    extractedText: "",
    editedText: "",
    textAnalysis: null,
    textError: null,
    zones: [],
    zoneResults: null,
    zoneError: null,
    zoneBusy: false,
  };

  function render() {
    const root = document.getElementById("screen-root");
    if (!root) return;

    const file = UIStore.getLastFile();
    const result = UIStore.getLastResult();

    if (result) {
      state.extractedText = result.text || "";
      state.editedText = state.extractedText;
    }

    root.innerHTML = `
      <div class="ocr-studio grid cols-3" style="gap: 16px; min-height: 600px;">
        <!-- LEFT PANEL: Document Info & Pages -->
        <aside class="card" style="max-width: 280px; flex-shrink: 0;">
          <div class="card-header flex between">
            <span>Document</span>
            <span class="badge ${file ? "ok" : "neutral"}">${file ? "Loaded" : "No file"}</span>
          </div>
          <div class="card-body" id="docInfo">
            ${renderDocInfo(file, result)}
          </div>

          <div class="card-header mt-3">Pages</div>
          <div class="card-body" id="thumbs">
            ${renderPages(file, result)}
          </div>

          <div class="card-header mt-3">Processing</div>
          <div class="card-body">
            ${renderProcessing(result)}
          </div>
        </aside>

        <!-- CENTER PANEL: Document Viewer -->
        <section class="card" style="flex: 1; min-width: 0; display: flex; flex-direction: column;">
          <div class="card-header flex between">
            <span>Viewer</span>
            <span class="flex gap-2">
              <button class="btn sm" id="zoomOut" title="Zoom out">−</button>
              <button class="btn sm" id="zoomFit" title="Fit to page">Fit</button>
              <button class="btn sm" id="zoomIn" title="Zoom in">+</button>
              <button class="btn sm" id="rotate" title="Rotate 90°">⟳</button>
              <button class="btn sm" id="scanBtn" title="Scan a document with your camera (phone)">Scan</button>
            </span>
          </div>
          <div class="card-body" id="viewer" style="flex: 1; display: flex; align-items: center; justify-content: center; overflow: auto; background: var(--surface-2); position: relative;">
            ${renderViewer(file)}
          </div>
          <div class="text-muted small mt-2 text-center">Zone overlays use relative (%) coordinates — accurate at 100% zoom with no rotation (detect/run resets the view).</div>
        </section>

        <!-- RIGHT PANEL: Extraction -->
        <aside class="card" style="max-width: 380px; flex-shrink: 0; display: flex; flex-direction: column;">
          <div class="card-header flex between">
            <span>Extraction</span>
            <span class="badge ${state.extractedText ? "ok" : "neutral"}">${state.extractedText ? "Ready" : "Empty"}</span>
          </div>
          <div class="card-body" style="flex: 1; overflow: auto; display: flex; flex-direction: column;">
            <div id="extractionInfo" class="mb-3">
              ${renderExtractionInfo(result)}
            </div>

            <div class="label mb-1">Language tools (real endpoints)</div>
            <div class="mb-3">
              <label class="checkbox"><input type="checkbox" id="optNormalizeHamza"> normalizeHamza</label><br>
              <label class="checkbox"><input type="checkbox" id="optRemoveDiacritics"> removeDiacritics</label><br>
              <label class="checkbox"><input type="checkbox" id="optApplyCorrections"> applyOcrCorrections</label>
            </div>

            <div class="label mb-1">Pre-OCR processing (POST /ocr)</div>
            <div class="mb-3">
              <label class="checkbox"><input type="checkbox" id="preDeskew"> deskew (auto)</label><br>
              <div class="mt-1">
                <label>Threshold
                  <select id="preThreshold">
                    <option value="">off</option>
                    <option value="auto">auto (Otsu)</option>
                    <option value="adaptive">adaptive (local)</option>
                  </select>
                </label>
              </div>
              <label class="checkbox"><input type="checkbox" id="preInvert"> invert</label><br>
              <label class="checkbox"><input type="checkbox" id="preDenoise"> denoise (median)</label><br>
              <label class="checkbox"><input type="checkbox" id="preTrim"> trim margins</label><br>
              <label class="checkbox"><input type="checkbox" id="preSharpen" checked> sharpen</label>
              <div class="mt-1">
                <label>Rotate
                  <select id="preRotate">
                    <option value="0">0°</option>
                    <option value="90">90°</option>
                    <option value="180">180°</option>
                    <option value="270">270°</option>
                  </select>
                </label>
              </div>
              <div class="mt-1">
                <label>Contrast
                  <select id="preContrast">
                    <option value="1">off</option>
                    <option value="0.75">0.75</option>
                    <option value="1.25">1.25</option>
                    <option value="1.5">1.5</option>
                    <option value="2">2.0</option>
                  </select>
                </label><br>
                <label>Gamma
                  <select id="preGamma">
                    <option value="1">off</option>
                    <option value="0.5">0.5</option>
                    <option value="1.5">1.5</option>
                    <option value="2">2.0</option>
                  </select>
                </label><br>
                <label>Blur
                  <select id="preBlur">
                    <option value="0">off</option>
                    <option value="1">1</option>
                    <option value="2">2</option>
                  </select>
                </label><br>
                <label>Padding
                  <select id="prePadding">
                    <option value="0">0px</option>
                    <option value="20">20px</option>
                    <option value="50">50px</option>
                    <option value="100">100px</option>
                  </select>
                </label><br>
                <label>Segmentation (PSM)
                  <select id="ocrPsm">
                    <option value="3">auto (3)</option>
                    <option value="6">uniform block (6)</option>
                    <option value="4">single column (4)</option>
                    <option value="11">sparse text (11)</option>
                    <option value="7">single line (7)</option>
                  </select>
                </label>
              </div>
            </div>

            <div class="label mb-1">Post-OCR processing (POST /ocr)</div>
            <div class="mb-3">
              <label class="checkbox"><input type="checkbox" id="postCollapse"> collapse whitespace</label><br>
              <label class="checkbox"><input type="checkbox" id="postJoinHyphenated"> join hyphenated lines</label><br>
              <label class="checkbox"><input type="checkbox" id="postEntities"> extract entities</label>
              <div class="mt-1">
                <label>Min word confidence
                  <select id="postMinConf">
                    <option value="0">off</option>
                    <option value="40">40%</option>
                    <option value="60">60%</option>
                    <option value="80">80%</option>
                  </select>
                </label>
              </div>
              <label class="label mt-1">Replacements (JSON rules)
                <textarea class="textarea mono" id="postReplacements" rows="2" placeholder='[{"pattern":"\\bteh\\b","replacement":"the"}]'></textarea>
              </label>
            </div>

            <div class="label mb-1">OCR zones (raster images)</div>
            <div class="flex gap-2 mb-2">
              <button class="btn sm" id="zoneDetectBtn">Detect zones</button>
              <button class="btn sm" id="zoneAddBtn">Add zone</button>
              <button class="btn sm" id="zoneClearBtn">Clear</button>
            </div>
            <div id="zoneList" class="mb-2">${renderZoneList()}</div>
            <div class="mb-2">
              <label>Language
                <select id="zoneLang">
                  <option value="eng">eng</option>
                  <option value="ara">ara</option>
                  <option value="fra">fra</option>
                  <option value="eng+ara">eng+ara</option>
                  <option value="eng+ara+fra">eng+ara+fra</option>
                </select>
              </label>
            </div>
            <button class="btn primary mb-3" id="zoneRunBtn">Run OCR (zones &amp; processing)</button>
            <div id="zoneResult" class="mb-3">${renderZoneResults()}</div>

            <div class="label mb-1">Raw OCR text (read-only)</div>
            <div id="rawTextWrapper" class="mb-2">
              <textarea class="textarea mono" id="rawText" rows="5" readonly>${escapeHtml(state.extractedText || "No OCR text available — run OCR from the Inbox.")}</textarea>
            </div>

            <div class="label mb-1">Edited text (local edits only, not persisted)</div>
            <div id="editedTextWrapper" class="mb-2 flex gap-2">
              <textarea class="textarea mono" id="editedText" rows="6" style="flex: 1;">${escapeHtml(state.editedText || state.extractedText)}</textarea>
              <div style="display: flex; flex-direction: column; gap: 4px;">
                <button class="btn sm" id="copyBtn">Copy</button>
                <button class="btn sm" id="exportBtn">Export .txt</button>
              </div>
            </div>

            <button class="btn primary mb-3" id="normalizeBtn">Analyze &amp; normalize</button>

            <div class="label mb-1">Text analysis output</div>
            <div id="textResult" class="flex-auto" style="overflow: auto;">
              ${renderTextAnalysis()}
            </div>
          </div>
        </aside>
      </div>
    `;

    bindEvents();
    updateViewerTransform();
    if (file) loadPreview();
    renderZoneOverlay();
  }

  function renderDocInfo(file, result) {
    if (!file) {
      return `
        <div class="alert info">
          <strong>No document loaded</strong>
          <p>Upload a file from the <strong>Document Inbox</strong> to view it here.</p>
        </div>`;
    }
    const pages = (result && result.pages) ? result.pages : (file.name.toLowerCase().endsWith(".pdf") ? "1 (PDF)" : "1 (image)");
    return `
      <div class="mb-2"><strong>File:</strong> <span style="overflow-wrap: anywhere;">${escapeHtml(file.name)}</span></div>
      <div class="mb-2 small"><strong>Type:</strong> ${escapeHtml(file.type || "unknown")}</div>
      <div class="mb-2 small"><strong>Size:</strong> ${(file.size / 1024).toFixed(1)} KB</div>
      <div class="mb-2 small"><strong>Pages:</strong> ${pages}</div>
    `;
  }

  function renderPages(file, result) {
    if (!file) {
      return `<p class="text-muted small">No document loaded.</p>`;
    }
    const isPdf = file.name.toLowerCase().endsWith(".pdf");
    if (isPdf) {
      return `
        <p class="text-muted small">PDF page thumbnails: unavailable (no backend page rendering).</p>
        <div class="d-flex gap-2 mt-2">
          <button class="btn sm" data-page="0">Page 1</button>
          <button class="btn sm disabled" disabled>+</button>
        </div>`;
    }
    return `
      <div class="d-flex justify-content-center">
        <div class="d-flex gap-1">
          <button class="btn sm active" data-page="0">Page 1</button>
        </div>
      </div>
      <p class="text-muted small mt-2">Single-page image. Multi-page support requires backend capability.</p>`;
  }

  function renderProcessing(result) {
    if (!result) {
      return `<p class="text-muted small">No processing info available.</p>`;
    }
    const conf = typeof result.confidence === "number" ? result.confidence.toFixed(1) + "%" : "—";
    const dir = result.direction || "ltr";
    return `
      <div class="mb-1"><strong>Language:</strong> ${escapeHtml(result.language || "—")}</div>
      <div class="mb-1"><strong>Confidence:</strong> ${conf}</div>
      <div class="mb-1"><strong>Direction:</strong> ${dir === "rtl" ? "RTL (Arabic)" : "LTR"}</div>
      <div class="mb-1"><strong>Contains Arabic:</strong> ${result.containsArabic ? "Yes" : "No"}</div>
      <div class="small"><strong>Warning:</strong> ${result.warning ? result.warningMessage || "Yes" : "No"}</div>
      ${result.preprocessing && result.preprocessing.steps ? `<div class="small"><strong>Pre-processing:</strong> ${escapeHtml(result.preprocessing.steps.join(", "))}</div>` : ""}
      ${result.entities ? `<div class="small"><strong>Entities:</strong> ${(result.entities.emails || []).length} emails, ${(result.entities.amounts || []).length} amounts, ${(result.entities.dates || []).length} dates</div>` : ""}
    `;
  }

  function renderExtractionInfo(result) {
    if (!result) {
      return `<p class="text-muted small">No extraction yet — run OCR from the Inbox.</p>`;
    }
    const conf = typeof result.confidence === "number" ? result.confidence.toFixed(1) + "%" : "—";
    const dir = result.direction === "rtl" ? "RTL" : "LTR";
    return `
      <div class="d-flex gap-3 flex-wrap">
        <span class="badge ok">Language: ${escapeHtml(result.language || "—")}</span>
        <span class="badge info">Confidence: ${conf}</span>
        <span class="badge ${result.containsArabic ? "warn" : "neutral"}">${dir}</span>
        <span class="badge ${result.warning ? "fail" : "ok"}">${result.warning ? "Low confidence" : "OK"}</span>
      </div>`;
  }

  function renderViewer(file) {
    if (!file) {
      return `
        <div class="alert info" style="max-width: 100%;">
          <strong>No document preview</strong>
          <p>Upload a file from the <strong>Document Inbox</strong> to view it here.</p>
        </div>`;
    }
    const isPdf = file.name.toLowerCase().endsWith(".pdf");
    if (isPdf) {
      return `
        <iframe id="previewPdf" src="about:blank" style="width: 100%; height: 100%; min-height: 400px; border: 1px solid var(--border); border-radius: var(--radius-sm);" title="PDF preview"></iframe>`;
    }
    return `
      <div style="position: relative; display: inline-block; max-width: 100%;">
        <img id="previewImg" alt="Document preview" style="display: block; max-width: 100%; height: auto; transform-origin: center center;" />
        <div id="zoneOverlay" style="position: absolute; inset: 0; pointer-events: none;"></div>
      </div>`;
  }

  function renderTextAnalysis() {
    if (state.textError) {
      return `<div class="alert error">${escapeHtml(state.textError)}</div>`;
    }
    if (state.textAnalysis) {
      return `<pre class="mono small" style="white-space: pre-wrap;">${escapeHtml(JSON.stringify(state.textAnalysis, null, 2))}</pre>`;
    }
    return `<p class="text-muted small">Click "Analyze &amp; normalize" to run text analysis on the edited text.</p>`;
  }

  function bindEvents() {
    document.getElementById("zoomIn").addEventListener("click", () => setZoom(state.zoom + 0.25));
    document.getElementById("zoomOut").addEventListener("click", () => setZoom(Math.max(0.25, state.zoom - 0.25)));
    document.getElementById("zoomFit").addEventListener("click", () => setZoom(1));
    document.getElementById("rotate").addEventListener("click", () => setRotation((state.rotation + 90) % 360));
    const scanBtn = document.getElementById("scanBtn");
    if (scanBtn) scanBtn.addEventListener("click", scanFromCamera);

    document.getElementById("editedText").addEventListener("input", (e) => {
      state.editedText = e.target.value;
    });

    document.getElementById("copyBtn").addEventListener("click", copyEditedText);
    document.getElementById("exportBtn").addEventListener("click", exportEditedText);
    document.getElementById("normalizeBtn").addEventListener("click", runTextAnalysis);

    document.querySelectorAll("[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.page = parseInt(btn.dataset.page, 10);
        document.querySelectorAll("[data-page]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });

    const zoneDetectBtn = document.getElementById("zoneDetectBtn");
    if (zoneDetectBtn) zoneDetectBtn.addEventListener("click", detectZones);
    const zoneAddBtn = document.getElementById("zoneAddBtn");
    if (zoneAddBtn) {
      zoneAddBtn.addEventListener("click", () => {
        state.zones.push({
          name: `zone_${state.zones.length + 1}`,
          x: 0.1, y: 0.1, width: 0.8, height: 0.2, lang: "",
        });
        refreshZoneEditor();
      });
    }
    const zoneClearBtn = document.getElementById("zoneClearBtn");
    if (zoneClearBtn) {
      zoneClearBtn.addEventListener("click", () => {
        state.zones = [];
        refreshZoneEditor();
      });
    }
    const zoneRunBtn = document.getElementById("zoneRunBtn");
    if (zoneRunBtn) zoneRunBtn.addEventListener("click", runZoneOcr);

    const zoneList = document.getElementById("zoneList");
    if (zoneList) {
      zoneList.addEventListener("input", (e) => {
        const idx = parseInt(e.target.dataset.zoneIdx, 10);
        const field = e.target.dataset.field;
        if (Number.isNaN(idx) || !state.zones[idx] || !field) return;
        if (field === "name" || field === "lang") {
          state.zones[idx][field] = e.target.value;
        } else {
          const v = parseFloat(e.target.value);
          if (!Number.isNaN(v)) state.zones[idx][field] = Math.max(0, Math.min(1, v / 100));
        }
        renderZoneOverlay();
      });
      zoneList.addEventListener("click", (e) => {
        const del = e.target.closest ? e.target.closest("[data-zone-del]") : null;
        if (!del) return;
        state.zones.splice(parseInt(del.dataset.zoneDel, 10), 1);
        refreshZoneEditor();
      });
    }
  }

  function renderZoneList() {
    if (!state.zones.length) {
      return `<p class="text-muted small">No zones defined. Detect zones automatically or add one manually.</p>`;
    }
    const rows = state.zones.map((z, i) => `
      <div class="flex gap-1 mb-1" style="align-items: center;">
        <input class="input" style="width: 92px;" data-zone-idx="${i}" data-field="name" value="${escapeHtml(z.name || "")}" title="Name">
        <input class="input" style="width: 54px;" type="number" step="1" min="0" max="100" data-zone-idx="${i}" data-field="x" value="${Math.round((z.x || 0) * 100)}" title="Left %">
        <input class="input" style="width: 54px;" type="number" step="1" min="0" max="100" data-zone-idx="${i}" data-field="y" value="${Math.round((z.y || 0) * 100)}" title="Top %">
        <input class="input" style="width: 54px;" type="number" step="1" min="0" max="100" data-zone-idx="${i}" data-field="width" value="${Math.round((z.width || 0) * 100)}" title="Width %">
        <input class="input" style="width: 54px;" type="number" step="1" min="0" max="100" data-zone-idx="${i}" data-field="height" value="${Math.round((z.height || 0) * 100)}" title="Height %">
        <select class="input" style="width: 80px;" data-zone-idx="${i}" data-field="lang" title="Language">
          ${["", "eng", "ara", "fra", "eng+ara"].map((l) => `<option value="${l}" ${z.lang === l ? "selected" : ""}>${l || "auto"}</option>`).join("")}
        </select>
        <button class="btn sm danger" data-zone-del="${i}" title="Delete zone">×</button>
      </div>`).join("");
    return rows + `<div class="text-muted small">Columns: name, left %, top %, width %, height %, language.</div>`;
  }

  function refreshZoneEditor() {
    const list = document.getElementById("zoneList");
    if (list) list.innerHTML = renderZoneList();
    renderZoneOverlay();
  }

  function renderZoneOverlay() {
    const ov = document.getElementById("zoneOverlay");
    if (!ov) return;
    ov.innerHTML = state.zones.map((z) => `
      <div style="position: absolute; left: ${z.x * 100}%; top: ${z.y * 100}%; width: ${z.width * 100}%; height: ${z.height * 100}%; border: 2px solid var(--primary, #2563eb); background: rgba(37, 99, 235, 0.08); box-sizing: border-box;">
        <span style="position: absolute; top: 0; left: 0; background: var(--primary, #2563eb); color: #fff; font-size: 10px; padding: 0 4px;">${escapeHtml(z.name || "")}</span>
      </div>`).join("");
  }

  function renderZoneResults() {
    if (state.zoneError) return `<div class="alert error">${escapeHtml(state.zoneError)}</div>`;
    if (state.zoneBusy) return `<div class="skeleton" style="height: 60px;"></div>`;
    const res = state.zoneResults;
    if (!res) return `<p class="text-muted small">Run zone OCR to see per-zone results. With no zones defined, the whole image is OCRed with the pre/post options above.</p>`;
    let out = "";
    if (Array.isArray(res.zones)) {
      out += res.zones.map((z) => `
        <div class="card mb-2" style="padding: 8px;">
          <div class="flex between"><strong>${escapeHtml(z.name || "zone")}</strong><span class="badge info">${escapeHtml(z.language || "")} · ${typeof z.confidence === "number" ? z.confidence.toFixed(1) + "%" : "—"}</span></div>
          <pre class="mono small" style="white-space: pre-wrap;">${escapeHtml(z.text || "")}</pre>
          ${z.preprocessing && z.preprocessing.steps ? `<div class="text-muted small">Pre: ${escapeHtml(z.preprocessing.steps.join(", "))}</div>` : ""}
        </div>`).join("");
    }
    if (res.entities) {
      out += `<div class="label mb-1">Entities</div><pre class="mono small" style="white-space: pre-wrap;">${escapeHtml(JSON.stringify(res.entities, null, 2))}</pre>`;
    }
    if (res.preprocessing && res.preprocessing.steps) {
      out += `<div class="text-muted small">Pre-processing: ${escapeHtml(res.preprocessing.steps.join(", "))}</div>`;
    }
    return out || `<p class="text-muted small">No text returned.</p>`;
  }

  function rerenderZoneResult() {
    const el = document.getElementById("zoneResult");
    if (el) el.innerHTML = renderZoneResults();
  }

  function collectPreprocessOptions() {
    const el = (id) => document.getElementById(id);
    const thresholdVal = el("preThreshold") ? el("preThreshold").value : "";
    return {
      deskew: !!(el("preDeskew") && el("preDeskew").checked),
      threshold: thresholdVal === "auto" || thresholdVal === "adaptive" ? thresholdVal : false,
      invert: !!(el("preInvert") && el("preInvert").checked),
      denoise: el("preDenoise") && el("preDenoise").checked ? 3 : false,
      trim: !!(el("preTrim") && el("preTrim").checked),
      sharpen: el("preSharpen") ? el("preSharpen").checked : true,
      rotate: el("preRotate") ? parseInt(el("preRotate").value, 10) || 0 : 0,
      contrast: el("preContrast") ? parseFloat(el("preContrast").value) || 1 : 1,
      gamma: el("preGamma") ? parseFloat(el("preGamma").value) || 1 : 1,
      blur: el("preBlur") ? parseFloat(el("preBlur").value) || 0 : 0,
      padding: el("prePadding") ? parseInt(el("prePadding").value, 10) || 0 : 0,
    };
  }

  function collectPostprocessOptions() {
    const el = (id) => document.getElementById(id);
    let replacements = [];
    const raw = el("postReplacements") ? el("postReplacements").value.trim() : "";
    if (raw) replacements = JSON.parse(raw);
    return {
      collapseWhitespace: !!(el("postCollapse") && el("postCollapse").checked),
      joinHyphenated: !!(el("postJoinHyphenated") && el("postJoinHyphenated").checked),
      extractEntities: !!(el("postEntities") && el("postEntities").checked),
      minWordConfidence: el("postMinConf") ? parseFloat(el("postMinConf").value) || 0 : 0,
      replacements,
    };
  }

  function zoneFileError() {
    const file = UIStore.getLastFile();
    if (!file) return "No file loaded — upload an image from the Document Inbox first.";
    if (file.name.toLowerCase().endsWith(".pdf")) return "Zones require a raster image (PDFs use embedded-text extraction).";
    return null;
  }

  async function detectZones() {
    const errText = zoneFileError();
    if (errText) {
      state.zoneError = errText;
      rerenderZoneResult();
      return;
    }
    state.zoneBusy = true;
    state.zoneError = null;
    rerenderZoneResult();
    try {
      const form = new FormData();
      form.append("file", UIStore.getLastFile());
      const res = await API.postForm("/ocr/zones/detect", form);
      state.zones = (res.zones || []).map((z) => ({ ...z, lang: z.lang || "" }));
      state.zoom = 1;
      state.rotation = 0;
      updateViewerTransform();
      refreshZoneEditor();
      if (DS.toast) DS.toast({ type: "success", message: `Detected ${state.zones.length} zone(s)` });
    } catch (err) {
      if (err.name !== "CancellationError") state.zoneError = err.message || "Zone detection failed";
    }
    state.zoneBusy = false;
    rerenderZoneResult();
  }

  async function runZoneOcr() {
    const errText = zoneFileError();
    if (errText) {
      state.zoneError = errText;
      rerenderZoneResult();
      return;
    }
    let postOptions;
    try {
      postOptions = collectPostprocessOptions();
    } catch (err) {
      state.zoneError = "Post-processing replacements JSON is invalid: " + err.message;
      rerenderZoneResult();
      return;
    }
    state.zoneBusy = true;
    state.zoneError = null;
    state.zoneResults = null;
    rerenderZoneResult();
    try {
      const form = new FormData();
      form.append("file", UIStore.getLastFile());
      const langSel = document.getElementById("zoneLang");
      form.append("lang", langSel ? langSel.value : "eng");
      const psmSel = document.getElementById("ocrPsm");
      if (psmSel) form.append("psm", psmSel.value);
      form.append("preprocess", JSON.stringify(collectPreprocessOptions()));
      form.append("postprocess", JSON.stringify(postOptions));
      if (state.zones.length) {
        form.append("zones", JSON.stringify(state.zones.map((z) => ({
          name: z.name,
          page: 1,
          x: z.x, y: z.y, width: z.width, height: z.height,
          ...(z.lang ? { lang: z.lang } : {}),
        }))));
      }
      const res = await API.postForm("/ocr", form);
      state.zoneResults = res;
      state.extractedText = res.text || "";
      state.editedText = state.extractedText;
      if (UIStore.setLastResult) UIStore.setLastResult(res);
      state.zoneBusy = false;
      render();
      if (DS.toast) DS.toast({ type: "success", message: "OCR finished" });
    } catch (err) {
      if (err.name !== "CancellationError") state.zoneError = err.message || "Zone OCR failed";
      state.zoneBusy = false;
      rerenderZoneResult();
    }
  }

  function setZoom(z) {
    state.zoom = z;
    updateViewerTransform();
  }
  function setRotation(r) {
    state.rotation = r;
    updateViewerTransform();
  }
  function updateViewerTransform() {
    const img = document.getElementById("previewImg");
    if (img) {
      img.style.transform = `scale(${state.zoom}) rotate(${state.rotation}deg)`;
    }
  }

  function scanFromCamera() {
    const started = global.MobileScan && global.MobileScan.openCamera((file) => {
      UIStore.setLastFile(file);
      if (typeof UIStore.setLastResult === "function") UIStore.setLastResult(null);
      state.extractedText = "";
      state.editedText = "";
      render();
    }, { title: "Scan document for OCR Studio" });
    if (!started && global.DS && global.DS.toast) {
      global.DS.toast({ type: "error", message: "Live camera scanning needs HTTPS/localhost in a supporting browser — upload a photo from the Document Inbox instead (the phone picker offers the camera)." });
    }
  }

  function loadPreview() {
    const file = UIStore.getLastFile();
    if (!file) return;

    state.isPdf = file.name.toLowerCase().endsWith(".pdf");

    if (state.previewObjectUrl) {
      URL.revokeObjectURL(state.previewObjectUrl);
    }

    if (state.isPdf) {
      const iframe = document.getElementById("previewPdf");
      if (iframe) {
        state.previewObjectUrl = URL.createObjectURL(file);
        iframe.src = state.previewObjectUrl;
      }
    } else {
      const img = document.getElementById("previewImg");
      if (img) {
        state.previewObjectUrl = URL.createObjectURL(file);
        img.src = state.previewObjectUrl;
        img.style.display = "block";
        img.addEventListener("load", renderZoneOverlay);
        // Reset zoom/rotation on new image
        state.zoom = 1;
        state.rotation = 0;
        updateViewerTransform();
      }
    }
  }

  function copyEditedText() {
    const text = document.getElementById("editedText").value || state.editedText;
    navigator.clipboard.writeText(text).then(() => {
      DS.toast({ type: "success", message: "Edited text copied to clipboard" });
    }).catch(() => {
      DS.toast({ type: "error", message: "Copy failed" });
    });
  }

  function exportEditedText() {
    const text = document.getElementById("editedText").value || state.editedText;
    if (!text.trim()) {
      DS.toast({ type: "warn", message: "No text to export" });
      return;
    }
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ocr-edited-text.txt";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    DS.toast({ type: "success", message: "Exported as ocr-edited-text.txt" });
  }

  async function runTextAnalysis() {
    const text = document.getElementById("editedText").value || state.editedText || state.extractedText;
    if (!text.trim()) {
      state.textError = "No text to analyze";
      rerenderTextResult();
      return;
    }
    state.textError = null;
    state.textAnalysis = null;
    rerenderTextResult();

    const out = document.getElementById("textResult");
    out.innerHTML = '<div class="skeleton" style="height: 80px;"></div>';

    const query = {};
    if (document.getElementById("optNormalizeHamza").checked) query.normalizeHamza = "true";
    if (document.getElementById("optRemoveDiacritics").checked) query.removeDiacritics = "true";
    if (document.getElementById("optApplyCorrections").checked) query.applyOcrCorrections = "true";

    try {
      // Use Arabic analysis endpoint (real)
      const res = await API.postText("/text/arabic/analyze", text, query);
      state.textAnalysis = res;
    } catch (err) {
      if (err.name === "CancellationError") return;
      state.textError = err.message || "Analysis failed";
    }
    rerenderTextResult();
  }

  function rerenderTextResult() {
    const out = document.getElementById("textResult");
    if (!out) return;
    if (state.textError) {
      out.innerHTML = `<div class="alert error">${escapeHtml(state.textError)}</div>`;
    } else if (state.textAnalysis) {
      out.innerHTML = `<pre class="mono small" style="white-space: pre-wrap;">${escapeHtml(JSON.stringify(state.textAnalysis, null, 2))}</pre>`;
    } else {
      out.innerHTML = `<p class="text-muted small">Click "Analyze &amp; normalize" to run text analysis on the edited text.</p>`;
    }
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  global.SCREENS = global.SCREENS || {};
  global.SCREENS["ocr-studio"] = { render, state };
})(typeof window !== "undefined" ? window : globalThis);