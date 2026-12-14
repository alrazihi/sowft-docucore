/**
 * PaddleOCR as an AI helper for form-template creation, plus the
 * template builder/extractor built on top of its detections.
 *
 * Flow: PaddleOCR (scripts/paddleocr_detect.py) detects text boxes on a
 * sample document -> buildFormTemplate() proposes extraction fields
 * (label/value pairs become named fields) -> the template is saved in
 * the form-templates registry -> extractFields() applies it to a later
 * document's OCR words by box containment.
 *
 * PaddleOCR runs out-of-process (Python via child_process) so the Node
 * service stays dependency-light; set PADDLE_PYTHON to the interpreter
 * that has paddleocr installed. When it is missing, detectWithPaddle
 * fails with HTTP 503 and the rest of the service is unaffected.
 */
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const HELPER = path.join(__dirname, "..", "..", "..", "scripts", "paddleocr_detect.py");
const INSTALL_HINT = "pip install -r scripts/requirements-paddle.txt";

function pythonCommand() {
  return process.env.PADDLE_PYTHON || "python";
}

const PADDLE_LANGS = {
  eng: "en",
  en: "en",
  fra: "french",
  fr: "french",
  french: "french",
  ara: "arabic",
  ar: "arabic",
  arabic: "arabic",
};

function toPaddleLang(lang) {
  return PADDLE_LANGS[String(lang || "eng").toLowerCase()] || "en";
}

function runPython(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonCommand(), args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("PaddleOCR helper timed out"));
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (err) => {
      clearTimeout(timer);
      err.status = 503;
      err.message = `Could not start Python (${pythonCommand()}): ${err.message}. ${INSTALL_HINT}`;
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout);
      const err = new Error(
        `PaddleOCR helper failed (exit ${code}): ${stderr.trim().split("\n").slice(-3).join(" ")}`
      );
      err.exitCode = code;
      err.status = code === 3 ? 503 : 500;
      if (code === 3) err.message = `PaddleOCR is not installed for ${pythonCommand()}. ${INSTALL_HINT}`;
      reject(err);
    });
  });
}

let statusCache = null;

/** Is paddleocr importable by the configured interpreter? (Cached.) */
async function paddleStatus({ refresh = false } = {}) {
  if (statusCache && !refresh) return statusCache;
  try {
    const out = await runPython([HELPER, "--status"], 60000);
    const version = out.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || "";
    statusCache = { available: true, version, python: pythonCommand() };
  } catch (err) {
    statusCache = { available: false, version: null, python: pythonCommand(), error: err.message };
  }
  return statusCache;
}

/**
 * Run PaddleOCR detection+recognition over an image buffer.
 * @returns {Promise<{width:number, height:number, detections:Array}>}
 *   detections: { text, confidence (0..1), box {x,y,width,height} in px }
 */
async function detectWithPaddle(buffer, { lang = "eng" } = {}) {
  const png = await sharp(buffer).png().toBuffer();
  const meta = await sharp(png).metadata();
  const tmpPath = path.join(
    os.tmpdir(),
    `docucore-paddle-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.png`
  );
  fs.writeFileSync(tmpPath, png);
  try {
    const timeoutMs = Number(process.env.PADDLE_TIMEOUT_MS) > 0 ? Number(process.env.PADDLE_TIMEOUT_MS) : 180000;
    const stdout = await runPython([HELPER, tmpPath, toPaddleLang(lang)], timeoutMs);
    const line = stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith("{")).pop();
    if (!line) throw Object.assign(new Error("PaddleOCR helper returned no JSON"), { status: 502 });
    const parsed = JSON.parse(line);
    const width = parsed.width || meta.width;
    const height = parsed.height || meta.height;
    const detections = (parsed.detections || [])
      .filter((d) => d && typeof d.text === "string" && Array.isArray(d.box) && d.box.length === 4)
      .map((d) => ({
        text: d.text,
        confidence: Number(d.confidence) || 0,
        box: {
          x: Number(d.box[0]),
          y: Number(d.box[1]),
          width: Number(d.box[2]) - Number(d.box[0]),
          height: Number(d.box[3]) - Number(d.box[1]),
        },
      }));
    return { width, height, detections };
  } finally {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
}

/* ---------------- template building (pure) ---------------- */

function slugify(label, fallback) {
  const slug = String(label || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)
    .replace(/_+$/g, "");
  return slug || fallback;
}

function overlapLen(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function groupLines(items) {
  const lines = [];
  for (const item of items) {
    const cy = item.y + item.height / 2;
    let line = lines.find((l) => cy >= l.y0 && cy <= l.y1);
    if (!line) {
      line = { y0: item.y, y1: item.y + item.height, items: [] };
      lines.push(line);
    }
    line.items.push(item);
    line.y0 = Math.min(line.y0, item.y);
    line.y1 = Math.max(line.y1, item.y + item.height);
  }
  for (const line of lines) line.items.sort((a, b) => a.x - b.x);
  lines.sort((a, b) => a.y0 - b.y0);
  return lines;
}

function isPlannedLabel(item, isNotLastInLine) {
  const t = item.text.trim();
  if (/[:：]\s*$/.test(t)) return true;
  // Position-based label: short non-sentence text followed by a value
  // on the same line (e.g. "Name  John Smith").
  return (
    isNotLastInLine &&
    t.length <= 40 &&
    t.split(/\s+/).length <= 4 &&
    !/[.!?]$/.test(t)
  );
}

/**
 * PaddleOCR often returns a whole line ("Name: John Smith") as one
 * detection. Split leading "Label:" detections into label + value
 * items (box split proportionally to text length) so the pairing
 * logic below can treat them as a normal key/value pair.
 */
function splitColonDetections(items) {
  const out = [];
  for (const item of items) {
    const m = item.text.match(/^(.{1,40}?[:：])\s+(\S.*)$/);
    if (!m || m[1].trim().split(/\s+/).length > 5) {
      out.push(item);
      continue;
    }
    const labelText = m[1].trim();
    const frac = labelText.length / item.text.length;
    const labelW = Math.max(1, Math.round(item.width * frac));
    out.push({ ...item, text: labelText, width: labelW, x1: item.x + labelW });
    out.push({
      ...item,
      text: m[2].trim(),
      x: item.x + labelW,
      x1: item.x1,
      width: Math.max(1, item.width - labelW),
    });
  }
  return out;
}

/**
 * Propose form fields from PaddleOCR detections.
 * @param {Array<{text, confidence, box:{x,y,width,height}}>} detections px boxes
 * @param {{width:number, height:number}} page
 * @returns {{fields: Array, source: object}}
 */
function buildFormTemplate(detections, page) {
  const W = page.width;
  const H = page.height;
  const rawItems = (detections || [])
    .filter((d) => d && d.text && d.text.trim() && d.box && d.box.width > 0 && d.box.height > 0)
    .map((d) => ({
      text: d.text.trim(),
      confidence: Number(d.confidence) || 0,
      x: d.box.x,
      y: d.box.y,
      width: d.box.width,
      height: d.box.height,
      x1: d.box.x + d.box.width,
      y1: d.box.y + d.box.height,
    }))
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const items = splitColonDetections(rawItems);
  const lines = groupLines(items);
  const consumed = new Set();
  const rawFields = [];

  const unionBox = (boxes) => ({
    x: Math.min(...boxes.map((b) => b.x)),
    y: Math.min(...boxes.map((b) => b.y)),
    width: Math.max(...boxes.map((b) => b.x1)) - Math.min(...boxes.map((b) => b.x)),
    height: Math.max(...boxes.map((b) => b.y1)) - Math.min(...boxes.map((b) => b.y)),
  });

  lines.forEach((line, li) => {
    line.items.forEach((item, ii) => {
      if (consumed.has(item)) return;
      const notLast = ii < line.items.length - 1;
      if (!isPlannedLabel(item, notLast)) return;

      // Same-line values: following items until the next label-like item.
      const values = [];
      for (let j = ii + 1; j < line.items.length; j++) {
        const cand = line.items[j];
        if (isPlannedLabel(cand, j < line.items.length - 1) && /[:：]\s*$/.test(cand.text)) break;
        values.push(cand);
      }

      // Label on its own line: value is the next line (if it is not
      // itself starting with a label and sits close below).
      if (values.length === 0 && notLast === false) {
        const next = lines[li + 1];
        if (next && next.items.length) {
          const gap = next.y0 - item.y1;
          const first = next.items[0];
          const xNear = first.x >= item.x - 0.05 * W && first.x <= item.x1 + 0.3 * W;
          if (gap <= 2.5 * Math.max(item.height, 1) && xNear && !/[:：]\s*$/.test(first.text)) {
            values.push(...next.items);
          }
        }
      }

      if (values.length === 0) return;
      const label = item.text.replace(/[:：]\s*$/, "").trim();
      consumed.add(item);
      values.forEach((v) => consumed.add(v));
      rawFields.push({
        label,
        boxPx: unionBox(values),
        sampleValue: values.map((v) => v.text).join(" "),
        confidence: values.reduce((s, v) => s + v.confidence, 0) / values.length,
      });
    });
  });

  // Leftover lines become unnamed fields (one per line).
  for (const line of lines) {
    const rest = line.items.filter((i) => !consumed.has(i));
    if (!rest.length) continue;
    rawFields.push({
      label: rest.map((i) => i.text).join(" ").slice(0, 60),
      boxPx: unionBox(rest),
      sampleValue: rest.map((i) => i.text).join(" "),
      confidence: rest.reduce((s, i) => s + i.confidence, 0) / rest.length,
    });
    rest.forEach((i) => consumed.add(i));
  }

  const usedNames = new Set();
  const r4 = (n) => Math.round(n * 10000) / 10000;
  const clamp01 = (n) => Math.max(0, Math.min(1, n));
  const fields = rawFields.slice(0, 50).map((f, idx) => {
    const base = slugify(f.label, `field_${idx + 1}`);
    let name = base;
    let suffix = 2;
    while (usedNames.has(name)) name = `${base}_${suffix++}`;
    usedNames.add(name);
    const padX = 0.004 * W;
    const padY = 0.08 * f.boxPx.height;
    const x0 = clamp01((f.boxPx.x - padX) / W);
    const y0 = clamp01((f.boxPx.y - padY) / H);
    const x1 = clamp01((f.boxPx.x + f.boxPx.width + padX) / W);
    const y1 = clamp01((f.boxPx.y + f.boxPx.height + padY) / H);
    return {
      name,
      label: f.label,
      box: {
        x: r4(x0),
        y: r4(y0),
        width: Math.max(0.0001, r4(x1 - x0)),
        height: Math.max(0.0001, r4(y1 - y0)),
      },
      sampleValue: f.sampleValue,
      confidence: Math.round((f.confidence || 0) * 1000) / 10,
    };
  });

  return {
    fields,
    source: { engine: "paddleocr", detections: items.length, lang: null },
  };
}

/* ---------------- template application (pure) ---------------- */

/**
 * Apply a template's relative field boxes to OCR words (pixel bboxes
 * from Tesseract: { text, confidence, bbox {x0,y0,x1,y1} }).
 */
function extractFields(template, words, page) {
  const W = page.width;
  const H = page.height;
  const fields = (template.fields || []).map((field) => {
    const b = field.box || field;
    const rect = {
      x0: b.x * W,
      y0: b.y * H,
      x1: (b.x + b.width) * W,
      y1: (b.y + b.height) * H,
    };
    const inside = (words || []).filter((w) => {
      if (!w || !w.bbox || !w.text || !w.text.trim()) return false;
      const cx = (w.bbox.x0 + w.bbox.x1) / 2;
      const cy = (w.bbox.y0 + w.bbox.y1) / 2;
      return cx >= rect.x0 && cx <= rect.x1 && cy >= rect.y0 && cy <= rect.y1;
    });
    // Reading order: cluster words into lines by vertical overlap
    // (raw y0 sort scrambles same-line words), then sort by x.
    const byCy = [...inside].sort(
      (a, b) => (a.bbox.y0 + a.bbox.y1) / 2 - (b.bbox.y0 + b.bbox.y1) / 2
    );
    const lines = [];
    for (const w of byCy) {
      const h = Math.max(1, w.bbox.y1 - w.bbox.y0);
      let line = lines.find((l) => overlapLen(w.bbox.y0, w.bbox.y1, l.y0, l.y1) > 0.3 * Math.min(h, l.y1 - l.y0));
      if (!line) {
        line = { y0: w.bbox.y0, y1: w.bbox.y1, items: [] };
        lines.push(line);
      }
      line.items.push(w);
      line.y0 = Math.min(line.y0, w.bbox.y0);
      line.y1 = Math.max(line.y1, w.bbox.y1);
    }
    const ordered = lines.flatMap((l) => l.items.sort((a, b) => a.bbox.x0 - b.bbox.x0));
    const value = ordered.map((w) => w.text).join(" ").trim();
    const confidence = ordered.length
      ? Math.round((ordered.reduce((s, w) => s + (Number(w.confidence) || 0), 0) / ordered.length) * 10) / 10
      : 0;
    return { name: field.name, label: field.label || "", value, confidence, words: ordered.length, found: value.length > 0 };
  });
  const values = {};
  for (const f of fields) values[f.name] = f.value;
  return { values, fields };
}

/** Zones equivalent of a template, reusable with POST /ocr { zones }. */
function templateToZones(template) {
  return (template.fields || []).map((f) => ({
    name: f.name,
    page: 1,
    x: f.box.x,
    y: f.box.y,
    width: f.box.width,
    height: f.box.height,
    ...(f.lang ? { lang: f.lang } : {}),
    ...(f.labels ? { labels: f.labels } : {}),
    ...(f.validation ? { validation: f.validation } : {}),
    ...(f.confidenceThreshold != null ? { confidenceThreshold: f.confidenceThreshold } : {}),
    ...(f.normalize ? { normalize: f.normalize } : {}),
  }));
}

module.exports = {
  HELPER,
  INSTALL_HINT,
  pythonCommand,
  toPaddleLang,
  paddleStatus,
  detectWithPaddle,
  buildFormTemplate,
  splitColonDetections,
  extractFields,
  templateToZones,
  slugify,
};
