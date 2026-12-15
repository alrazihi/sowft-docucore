const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { createWorker, createScheduler } = require("tesseract.js");
const sharp = require("sharp");
require("dotenv").config();

const { processArabicPipeline, tokenizeArabicText, containsArabic, detectTextDirection } = require("./src/arabicPipeline");
const { processFrenchPipeline, containsFrench } = require("./src/frenchPipeline");
const { preprocessImageBuffer } = require("./src/modules/ocr-processing/preprocess");
const { rasterizePdfPages, pdfPageCount } = require("./src/modules/ocr-processing/pdf-raster");
const duplicatesModule = require("./src/modules/document-repository/duplicates");
const fieldValidationModule = require("./src/modules/ocr-processing/field-validation");
const { createHotFolderService } = require("./src/modules/ingestion/hot-folder");
const accountingExportModule = require("./src/modules/ocr-processing/accounting-export");
const fullTextSearch = require("./src/modules/document-repository/full-text-search");
const reviewWorkflowModule = require("./src/modules/review-workstation/workflow");
const { applyPostProcessing, extractEntities } = require("./src/modules/ocr-processing/postprocess");
const { detectTextZones } = require("./src/modules/ocr-processing/zone-detect");
const zonesModule = require("./src/modules/ocr-processing/zones");
const paddleModule = require("./src/modules/ocr-processing/paddle");
const formTemplatesModule = require("./src/modules/ocr-processing/form-templates");
const algerianTemplatesModule = require("./src/modules/ocr-processing/algerian-templates");
algerianTemplatesModule.seedPredefinedTemplates({ formTemplatesModule, zonesModule });
const { createOcrMetrics, createRequestUsage } = require("./src/modules/ocr-processing/metrics");
const ocrMetrics = createOcrMetrics();
const requestUsage = createRequestUsage();
let serverShuttingDown = false;

/**
 * Fail-fast production secret check (pure; returns problem strings).
 * Wired at listen time only — importing the app (tests) never exits.
 */
function validateProductionSecrets(env = process.env) {
  const problems = [];
  const keys = String(env.API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
  if (!keys.length) problems.push("API_KEYS is not set");
  if (keys.some((k) => /change-me/i.test(k))) problems.push("API_KEYS contains a placeholder value (change-me…)");
  const secret = String(env.OAUTH_SECRET || "");
  if (!secret) problems.push("OAUTH_SECRET is not set");
  else if (/change-me/i.test(secret) || secret.length < 16) problems.push("OAUTH_SECRET is a placeholder or shorter than 16 characters");
  if (env.UI_DEV_API_KEY) problems.push("UI_DEV_API_KEY is set (loopback dev-key shim must stay off in production)");
  return problems;
}
const busyLangs = new Set();
const { isBmp, decodeBmpToPng } = require("./src/modules/ocr-processing/bmp");
const { createUserStore } = require("./src/modules/auth/user-store");
const userStore = createUserStore();

// Role -> first RBAC_ASSIGNMENTS env key with that exact role. Login
// sessions carry per-user apiKeys; app.js translates them to one of
// these keys so the existing API-key/RBAC machinery stays authoritative.
function roleEnvKeys() {
  const map = new Map();
  for (const entry of (process.env.RBAC_ASSIGNMENTS || "").split(",")) {
    const [key, role] = entry.split("=").map((s) => s && s.trim());
    if (key && role && !map.has(role)) map.set(role, key);
  }
  return map;
}
function roleEnvKey(role) {
  return roleEnvKeys().get(role) || null;
}
for (const seed of userStore.listSeedUsers()) {
  if (!roleEnvKey(seed.role)) {
    console.warn(`User store: no RBAC_ASSIGNMENTS key for seed role '${seed.role}' (${seed.username}) — its /api/v1 access will be denied until one is configured.`);
  }
}

const app = express();

const PORT = parseInt(process.env.PORT || "5000", 10);
const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE || "10485760", 10);
const MIN_FILE_SIZE = parseInt(process.env.MIN_FILE_SIZE || "1024", 10);
const DEFAULT_CONFIDENCE_THRESHOLD = parseInt(process.env.CONFIDENCE_THRESHOLD || "60", 10);
const OCR_TIMEOUT_MS = parseInt(process.env.OCR_TIMEOUT_MS || "120000", 10);
const PDF_OCR_MAX_PAGES = parseInt(process.env.PDF_OCR_MAX_PAGES || "10", 10);
const PDF_RASTER_SCALE = parseFloat(process.env.PDF_RASTER_SCALE || "2");
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX || "20", 10);
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || "900000", 10);
const CORS_ORIGINS = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
  : ["http://localhost:3000", "http://localhost:5000"];

const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/tiff", "image/bmp", "image/x-bmp", "image/x-ms-bmp"];
const ALLOWED_EXTENSIONS = [".png", ".jpg", ".jpeg", ".tiff", ".bmp", ".pdf"];
const VALID_LANGUAGES = ["eng", "ara", "fra", "eng+ara", "eng+fra", "ara+fra", "eng+ara+fra"];

function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1")
    );
  } catch {
    return false;
  }
}

const corsOptions = {
  origin: (origin, callback) => {
    // Loopback origins on any port are always allowed: the bundled UI is
    // served from this same host, and rejecting it (e.g. 127.0.0.1:5000 or
    // localhost:5001) broke every browser POST with a CORS 500.
    if (!origin || CORS_ORIGINS.includes(origin) || isLoopbackOrigin(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "x-api-key"],
};

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      // OCR Studio previews the selected file via URL.createObjectURL
      // (blob:) in an <img> for images and an <iframe> for PDFs.
      imgSrc: ["'self'", "data:", "blob:"],
      frameSrc: ["'self'", "blob:"],
      childSrc: ["'self'", "blob:"],
    },
  },
}));
app.use(cors(corsOptions));
app.use(morgan("combined"));
app.use(express.json({ limit: "10mb" }));

// Request ID tracing: honour a well-formed inbound X-Request-Id, else
// mint one; always echo it so clients/logs can correlate a request.
app.use((req, res, next) => {
  const incoming = req.get("x-request-id");
  const id = /^[A-Za-z0-9-]{8,64}$/.test(incoming || "") ? incoming : crypto.randomUUID();
  req.id = id;
  res.set("X-Request-Id", id);
  next();
});

// Per-route usage counters for GET /api/v1/usage (static assets skipped).
app.use((req, res, next) => {
  const p = req.path || "";
  if (/^(\/css|\/js|\/icons)\//.test(p) || /\.(js|css|svg|png|ico|webmanifest)$/.test(p)) return next();
  res.on("finish", () => requestUsage.observe(req.method, p, res.statusCode));
  next();
});

const uploadLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many uploads, please try again later." },
});

const textLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX * 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
});

function validateImageFormat(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return `Unsupported file extension: ${ext}. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`;
  }
  if (file.mimetype && !ALLOWED_IMAGE_TYPES.includes(file.mimetype) && file.mimetype !== "application/pdf") {
    return `Unsupported MIME type: ${file.mimetype}`;
  }
  return null;
}

function validateFileSize(file) {
  if (!file.size || file.size < MIN_FILE_SIZE) {
    return `File too small: ${file.size} bytes. Minimum: ${MIN_FILE_SIZE} bytes`;
  }
  if (file.size > MAX_FILE_SIZE) {
    return `File too large: ${file.size} bytes. Maximum: ${MAX_FILE_SIZE} bytes`;
  }
  return null;
}

async function validateImageContent(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return null;
  try {
    // sharp cannot decode BMP; transcode in place to PNG so validation
    // and every downstream sharp-based step works for .bmp uploads.
    const raw = fs.readFileSync(filePath);
    if (isBmp(raw)) {
      try {
        fs.writeFileSync(filePath, await decodeBmpToPng(raw));
      } catch (err) {
        return `Unsupported BMP image: ${err.message}`;
      }
    }
  } catch {
    // Fall through to the sharp validation below.
  }
  try {
    const metadata = await sharp(filePath).metadata();
    if (!metadata.format) {
      return "Unable to determine image format";
    }
    return null;
  } catch {
    return "File content is not a valid image";
  }
}

function validateLanguage(lang) {
  if (!VALID_LANGUAGES.includes(lang)) {
    return `Unsupported language: ${lang}. Allowed: ${VALID_LANGUAGES.join(", ")}`;
  }
  return null;
}

/**
 * Parse the optional `psm` form field (Tesseract page segmentation mode,
 * integer 0-13; 3 = fully automatic, the default). Returns null when
 * absent, the string "invalid" when malformed, otherwise the integer.
 */
function parsePsm(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 13) return "invalid";
  return n;
}

function checkConfidenceThreshold(confidence, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  if (confidence < threshold) {
    return { warning: true, message: `Low OCR confidence: ${confidence}% (threshold: ${threshold}%)` };
  }
  return { warning: false };
}

const pdfParse = require("pdf-parse");

// Rebuilds the xref table/trailer from scanned object offsets. Some PDFs
// (and PDFs generated by certain pdf-lib platform/version combinations)
// ship xref tables the bundled pdf.js parser rejects with
// "bad XRef entry"; rescanning "N G obj" headers lets us retry the parse
// with a well-formed table. Returns null when no table can be rebuilt
// (e.g. xref-stream PDFs or non-PDF input).
function repairPdfXref(dataBuffer) {
  const src = dataBuffer.toString("latin1");
  const offsets = new Map();
  const objRe = /(?:^|\r?\n)(\d+) (\d+) obj(?=[\s<(\[])/g;
  let m;
  while ((m = objRe.exec(src)) !== null) {
    const num = parseInt(m[1], 10);
    if (!offsets.has(num)) {
      offsets.set(num, {
        gen: parseInt(m[2], 10),
        offset: m.index + m[0].indexOf(m[1]),
      });
    }
  }
  if (offsets.size === 0) return null;

  const xrefRe = /\bxref[ \t]*\r?\n\d+ \d+[ \t]*\r?\n/g;
  let xm;
  let truncIdx = -1;
  while ((xm = xrefRe.exec(src)) !== null) truncIdx = xm.index;
  if (truncIdx < 0) return null;

  const trailerSrc = src.slice(truncIdx);
  const rootRef =
    trailerSrc.match(/\/Root\s+(\d+)\s+(\d+)\s+R/) ||
    (() => {
      for (const [num, info] of offsets) {
        const seg = src.slice(info.offset, info.offset + 240);
        if (/\/Type\s*\/Catalog/.test(seg)) return [null, String(num), String(info.gen)];
      }
      return null;
    })();
  if (!rootRef) return null;
  const infoRef = trailerSrc.match(/\/Info\s+(\d+)\s+(\d+)\s+R/);

  let head = src.slice(0, truncIdx);
  if (!head.endsWith("\n")) head += "\n";
  const xrefPos = head.length;
  const maxNum = Math.max(...offsets.keys());
  let entries = "";
  for (let i = 0; i <= maxNum; i++) {
    const o = offsets.get(i);
    entries += o
      ? `${String(o.offset).padStart(10, "0")} ${String(o.gen).padStart(5, "0")} n \n`
      : "0000000000 65535 f \n";
  }
  const trailer =
    `\ntrailer\n<<\n/Size ${maxNum + 1}\n/Root ${rootRef[1]} ${rootRef[2]} R\n` +
    (infoRef ? `/Info ${infoRef[1]} ${infoRef[2]} R\n` : "") +
    `>>\n\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(head + `xref\n0 ${maxNum + 1}\n` + entries + trailer, "latin1");
}

async function extractPdfText(filePath) {
  let dataBuffer;
  try {
    dataBuffer = fs.readFileSync(filePath);
  } catch (err) {
    console.error("PDF parsing error:", err.message);
    throw new Error("PDF parsing is currently unavailable");
  }
  try {
    // pdf-parse v1 returns a Promise; reading .text synchronously yielded "".
    // Hand pdf.js a fresh Uint8Array copy: the bundled pdf.js misreads
    // pooled Buffers with byteOffset !== 0 (as returned by
    // fs.readFileSync for small files), throwing "bad XRef entry".
    const pdfData = await pdfParse(new Uint8Array(dataBuffer));
    return pdfData.text || "";
  } catch (err) {
    const repaired = repairPdfXref(dataBuffer);
    if (repaired) {
      try {
        const pdfData = await pdfParse(new Uint8Array(repaired));
        return pdfData.text || "";
      } catch (retryErr) {
        // Fall through to the unavailable error below.
      }
    }
    console.error("PDF parsing error:", err.message);
    throw new Error("PDF parsing is currently unavailable");
  }
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, "uploads");
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `ocr-${Date.now()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const allowed = [".png", ".jpg", ".jpeg", ".tiff", ".bmp", ".pdf"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error("Unsupported file type"), false);
  },
});

// Serve the enterprise OCR UI from public/ui/
// no-cache on code assets so browsers revalidate after UI fixes instead of
// running stale JS from heuristic cache.
app.use(express.static(path.join(__dirname, "public", "ui"), {
  setHeaders(res, filePath) {
    if (/\.(js|css|html)$/.test(filePath)) res.setHeader("Cache-Control", "no-cache");
  },
}));

let scheduler = null;

function getScheduler() {
  if (!scheduler) {
    scheduler = createScheduler();
  }
  return scheduler;
}

// One Tesseract.js worker per requested language string (e.g. "eng",
// "ara", "eng+ara"), created lazily and registered with the shared
// scheduler. Without registration the scheduler rejects every job
// ("You need to have at least one worker before adding jobs").
// Worker-creation failures are not cached, so a later request retries.
const workerPromises = new Map();
const workerChains = new Map();
// Page-segmentation mode last applied per worker language, so requests can
// select a PSM (tessedit_pageseg_mode) without leaking it into later jobs
// that did not ask for one (shared cached workers).
const workerPsm = new Map();

function ensureWorker(lang) {
  if (!workerPromises.has(lang)) {
    const promise = (async () => {
      const worker = await createWorker(lang);
      getScheduler().addWorker(worker);
      return worker;
    })();
    promise.catch(() => workerPromises.delete(lang));
    workerPromises.set(lang, promise);
  }
  return workerPromises.get(lang);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("OCR processing timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runOcr(buffer, lang = "eng", psm = null) {
  const worker = await ensureWorker(lang);
  // Serialize jobs per worker: a single Tesseract worker handles one
  // recognition at a time. (The v5 scheduler's dequeue picks any idle
  // worker regardless of language, so jobs are dispatched to the
  // per-language worker directly; workers stay registered with the
  // scheduler purely for lifecycle/termination.)
  const prev = workerChains.get(lang) || Promise.resolve();
  const job = prev.catch(() => {}).then(async () => {
    busyLangs.add(lang);
    try {
      const want = psm == null ? "3" : String(psm);
      if (workerPsm.get(lang) !== want && typeof worker.setParameters === "function") {
        await worker.setParameters({ tessedit_pageseg_mode: want });
        workerPsm.set(lang, want);
      }
      return await worker.recognize(buffer);
    } finally {
      busyLangs.delete(lang);
    }
  });
  workerChains.set(lang, job.catch(() => {}));
  const { data } = await withTimeout(job, OCR_TIMEOUT_MS);
  return data;
}

/**
 * Duplicate check for a fresh OCR upload (Bulk 2): fingerprint the
 * uploaded file bytes + OCR text and match against documents already
 * in the default tenant. Computed BEFORE registration so the response
 * can warn ("duplicateOf"-style matches); the fingerprint is then
 * stored with the new document via registerOcrDocument.
 */
function ocrDuplicates(filePath, text) {
  try {
    const repository = documentRepoModule.repository;
    const fingerprint = duplicatesModule.buildFingerprint({ contentBuffer: fs.readFileSync(filePath), text: text || "" });
    const docs = repository.listDocuments("default", { limit: 10000, offset: 0 });
    return { fingerprint, duplicates: duplicatesModule.findDuplicates(fingerprint, docs) };
  } catch (err) {
    return { fingerprint: null, duplicates: [] };
  }
}

/**
 * Register a completed OCR job as a document in the default tenant
 * so /api/v1/documents stats and the Overview activity feed reflect
 * real usage. Best-effort: failures are logged, never break OCR.
 */
async function registerOcrDocument({ title, lang, confidence, text, docType = "document", metadata = {}, fingerprint = null }) {
  try {
    const repository = documentRepoModule.repository;
    if (!repository.getTenant("default")) {
      await repository.createTenant({ id: "default", name: "Default" });
    }
    return await repository.registerDocument({
      tenantId: "default",
      title: title || "Untitled OCR document",
      docType,
      ocrStatus: "indexed",
      extractedText: text ? String(text).slice(0, 5000) : null,
      metadata: {
        source: "ocr",
        lang: lang || "eng",
        ...(Number.isFinite(confidence) ? { confidence } : {}),
        ...metadata,
        ...(fingerprint ? { fingerprint } : {}),
      },
      createdBy: "ui-ocr",
    });
  } catch (err) {
    console.warn("Failed to register OCR document:", err.message);
    return null;
  }
}

/**
 * Cross-field validation + confidence routing (Bulk 3): attach
 * `validation` (invoice arithmetic, IBAN/RIB checksums, date order)
 * and `routing` (auto-accept vs review) to an OCR response. Best
 * effort — failures are logged and never break OCR. `confidence`
 * may be null to skip the document-level check (embedded-text PDFs
 * report confidence 0 by convention).
 */
function attachValidation(response, { fields = null, confidence = null, fieldConfidences = null, fieldThresholds = null } = {}) {
  try {
    const validation = fieldValidationModule.validateExtractedDocument({ text: response && response.text ? response.text : "", fields });
    const routing = fieldValidationModule.routeByConfidence({ confidence, fieldConfidences, fieldThresholds, validation });
    if (response) {
      response.validation = validation;
      response.routing = routing;
    }
    return { validation, routing };
  } catch (err) {
    console.warn("Field validation failed:", err.message);
    return { validation: null, routing: null };
  }
}

function validationMetadata(validation, routing) {
  return {
    ...(validation ? { validationValid: validation.valid, validationSummary: validation.summary } : {}),
    ...(routing ? { route: routing.route, routingReasons: routing.reasons } : {}),
  };
}

/** Opt-in (AUTO_CREATE_REVIEW_TASKS=true): queue a human review task. */
function maybeCreateReviewTask(documentId, routing) {
  if (process.env.AUTO_CREATE_REVIEW_TASKS !== "true" || !documentId || !routing || routing.route !== "review") return null;
  try {
    const task = reviewWorkflowModule.workflow.createTask({ documentId, reviewer: "auto-routing" });
    return task.id;
  } catch (err) {
    console.warn("Failed to auto-create review task:", err.message);
    return null;
  }
}

const HOT_FOLDER_MIME_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".tiff": "image/tiff", ".bmp": "image/bmp", ".pdf": "application/pdf" };

/**
 * OCR one hot-folder file through the same pipeline as POST /ocr
 * (format/size/content checks, embedded-or-raster PDF handling,
 * Bulk 2 duplicate fingerprinting, Bulk 3 validation + routing,
 * document registration). Throws on validation/OCR failure so the
 * hot-folder service files the document under error/.
 */
async function ocrHotFolderFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const file = { originalname: path.basename(filePath), mimetype: HOT_FOLDER_MIME_TYPES[ext] || "application/octet-stream", path: filePath, size: fs.statSync(filePath).size };
  const formatError = validateImageFormat(file);
  if (formatError) throw new Error(formatError);
  const sizeError = validateFileSize(file);
  if (sizeError) throw new Error(sizeError);
  const contentError = await validateImageContent(filePath);
  if (contentError) throw new Error(contentError);
  const lang = process.env.HOT_FOLDER_LANG || "eng";
  const langError = validateLanguage(lang);
  if (langError) throw new Error(langError);
  const title = path.basename(filePath);
  if (ext === ".pdf") {
    const { response, metricConfidence } = await ocrPdf(filePath, lang, {}, {}, {}, null);
    const dup = ocrDuplicates(filePath, response.text);
    const { validation, routing } = attachValidation(response, { confidence: response.ocrMode === "raster" ? metricConfidence : null });
    const registered = await registerOcrDocument({ title, lang, confidence: metricConfidence, text: response.text, docType: "ocr-pdf", metadata: { source: "hot-folder", pages: response.pages, ocrMode: response.ocrMode, ...validationMetadata(validation, routing) }, fingerprint: dup.fingerprint });
    const taskId = maybeCreateReviewTask(registered && registered.id, routing);
    if (taskId) routing.reviewTaskId = taskId;
    return { text: response.text, confidence: metricConfidence, route: routing.route, validationValid: validation.valid, duplicates: dup.duplicates.length };
  }
  const pre = await preprocessImageWithInfo(filePath, {});
  const result = await runOcr(pre.buffer, lang, null);
  const response = buildOcrResponse(result, lang, {}, {}, { steps: pre.steps, skewAngle: pre.skewAngle });
  const dup = ocrDuplicates(filePath, response.text);
  const { validation, routing } = attachValidation(response, { confidence: response.confidence });
  const registered = await registerOcrDocument({ title, lang, confidence: response.confidence, text: response.text, docType: "ocr-image", metadata: { source: "hot-folder", ...validationMetadata(validation, routing) }, fingerprint: dup.fingerprint });
  const taskId = maybeCreateReviewTask(registered && registered.id, routing);
  if (taskId) routing.reviewTaskId = taskId;
  return { text: response.text, confidence: response.confidence, route: routing.route, validationValid: validation.valid, duplicates: dup.duplicates.length };
}

let hotFolderService = null;

/** Singleton hot-folder service when HOT_FOLDER_DIR is configured, else null. */
function getHotFolderService() {
  if (hotFolderService) return hotFolderService;
  const directory = process.env.HOT_FOLDER_DIR;
  if (!directory) return null;
  hotFolderService = createHotFolderService({
    directory,
    pollIntervalMs: parseInt(process.env.HOT_FOLDER_POLL_MS || "2000", 10),
    stableMs: parseInt(process.env.HOT_FOLDER_STABLE_MS || "3000", 10),
    ocrFile: ocrHotFolderFile,
  });
  return hotFolderService;
}

async function preprocessImageWithInfo(imagePath, options = {}) {
  return preprocessImageBuffer(fs.readFileSync(imagePath), options);
}

async function preprocessImage(imagePath, options = {}) {
  const { buffer } = await preprocessImageWithInfo(imagePath, options);
  return buffer;
}

function buildOcrResponse(result, lang, arabicOptions = {}, postOptions = {}, processingInfo = null) {
  const {
    convertNumerals = false,
    normalizeHamza = false,
    normalizeTaMarbuta = false,
    normalizeAlifMaqsura = false,
    normalizeTatweel = false,
    removeDiacritics = false,
    applyOcrCorrections = false,
  } = arabicOptions;

  const processed = applyPostProcessing({ text: result.text || "", words: result.words }, postOptions);
  const cleanedText = processed.text;
  const confidenceWarning = checkConfidenceThreshold(result.confidence || 0);
  const arabicDetected = containsArabic(cleanedText);
  const direction = detectTextDirection(cleanedText);
  const pipeline = processArabicPipeline(cleanedText, {
    normalizeHamza,
    normalizeTaMarbuta,
    normalizeAlifMaqsura,
    normalizeTatweel,
    removeDiacritics,
    convertNumerals,
    applyOcrCorrections,
  });

  const response = {
    text: cleanedText,
    language: lang,
    confidence: result.confidence || 0,
    words: processed.words ? processed.words.length : (result.words?.length || 0),
    warning: confidenceWarning.warning,
    warningMessage: confidenceWarning.message,
    containsArabic: arabicDetected,
    direction,
    ...pipeline,
  };
  if (processed.entities) response.entities = processed.entities;
  if (processingInfo) response.preprocessing = processingInfo;
  if (processingInfo && processingInfo.psm != null) response.psm = processingInfo.psm;
  return response;
}

/**
 * OCR a PDF upload. Text PDFs keep the exact embedded-text fast path
 * (ocrMode "embedded", real page count when available). Scanned,
 * image-only PDFs — the common company case — are rasterised page by
 * page (MuPDF) and OCR'd through the normal preprocess pipeline
 * (ocrMode "raster"), capped at PDF_OCR_MAX_PAGES pages with a
 * truncated flag. Returns the ready-to-send response plus the mean
 * confidence for metrics (null on the embedded path, as before) and
 * the flattened word list (page-annotated) for TSV output.
 */
async function ocrPdf(filePath, lang, arabicOptions, postOptions, preprocessOptions, psm) {
  const pdfText = await api.extractPdfText(filePath);
  if ((pdfText || "").trim()) {
    const response = api.buildOcrResponse({ text: pdfText, confidence: 0, words: [] }, lang, arabicOptions, postOptions);
    response.pages = (await pdfPageCount(fs.readFileSync(filePath))) || Math.max(1, pdfText.split("\f").length);
    response.ocrMode = "embedded";
    return { response, metricConfidence: null, words: [] };
  }

  const fileBuffer = fs.readFileSync(filePath);
  const raster = await rasterizePdfPages(repairPdfXref(fileBuffer) || fileBuffer, {
    maxPages: PDF_OCR_MAX_PAGES,
    scale: PDF_RASTER_SCALE,
  });
  if (!raster.available || !raster.pages.length) {
    const response = api.buildOcrResponse({ text: "", confidence: 0, words: [] }, lang, arabicOptions, postOptions);
    response.pages = raster.pageCount || 1;
    response.ocrMode = "embedded-only";
    response.pageResults = [];
    if (!raster.available) response.rasterUnavailable = true;
    if (raster.error) response.pdfError = raster.error;
    return { response, metricConfidence: null, words: [] };
  }

  const pageResults = [];
  const texts = [];
  const allWords = [];
  const stepsAll = [];
  let confidenceSum = 0;
  let confidenceCount = 0;
  for (const rasterPage of raster.pages) {
    const pre = await preprocessImageBuffer(rasterPage.png, preprocessOptions);
    const result = await runOcr(pre.buffer, lang, psm);
    const pageResponse = api.buildOcrResponse(result, lang, arabicOptions, postOptions, {
      steps: pre.steps,
      skewAngle: pre.skewAngle,
      ...(psm != null ? { psm } : {}),
    });
    texts.push(pageResponse.text);
    if (Number.isFinite(result.confidence)) {
      confidenceSum += result.confidence;
      confidenceCount += 1;
    }
    (result.words || []).forEach((w) => allWords.push({ ...w, page: rasterPage.page }));
    pageResults.push({ page: rasterPage.page, confidence: result.confidence || 0, textLength: (pageResponse.text || "").length });
    stepsAll.push(...(pre.steps || []));
  }
  const meanConfidence = confidenceCount ? Math.round((confidenceSum / confidenceCount) * 10) / 10 : 0;
  const response = api.buildOcrResponse(
    { text: texts.join("\n\n"), confidence: meanConfidence, words: allWords },
    lang,
    arabicOptions,
    postOptions,
    { steps: stepsAll, ...(psm != null ? { psm } : {}) }
  );
  response.pages = raster.pageCount;
  response.ocrMode = "raster";
  response.pageResults = pageResults;
  if (raster.truncated) response.truncated = true;
  return { response, metricConfidence: meanConfidence, words: allWords };
}

const api = { runOcr, extractPdfText, repairPdfXref, getScheduler, buildOcrResponse, ocrPdf, rasterizePdfPages, pdfPageCount, preprocessImage, preprocessImageWithInfo, preprocessImageBuffer, applyPostProcessing, extractEntities, detectTextZones, zonesModule, paddleModule, formTemplatesModule, fieldValidationModule, accountingExportModule, fullTextSearch, ocrHotFolderFile, getHotFolderService, ocrMetrics, requestUsage, validateProductionSecrets, registerOcrDocument, userStore };

app.get("/api/v1/hot-folder/status", (req, res) => {
  const service = getHotFolderService();
  if (!service) return res.json({ enabled: false, running: false });
  return res.json({ enabled: true, ...service.status() });
});

app.post("/api/v1/hot-folder/scan", async (req, res) => {
  const service = getHotFolderService();
  if (!service) return res.status(404).json({ error: "Hot folder is not configured (set HOT_FOLDER_DIR)" });
  const summary = await service.scanOnce();
  return res.json({ summary, status: service.status() });
});

function sendAccountingExport(res, result, requestedFileName) {
  const fileName = accountingExportModule.fileNameFor(requestedFileName, result.extension);
  res.set({
    "Content-Type": result.contentType,
    "Content-Disposition": `attachment; filename="${fileName}"`,
    "X-Export-Rows": String(result.rowCount),
  });
  return res.send(result.buffer);
}

// Accounting export (Bulk 5): POST renders caller-supplied extracted
// documents through an explicit profile (or one derived from a form
// template); GET renders documents already registered from
// form-extract runs of a template (values persisted in
// metadata.extractedFields) through the template-derived profile.
app.post("/api/v1/accounting-export", async (req, res) => {
  try {
    const body = req.body || {};
    let profile = body.profile || null;
    if (body.templateId) {
      const template = formTemplatesModule.getFormTemplate(String(body.templateId));
      if (!template) return res.status(404).json({ error: `Form template '${body.templateId}' not found` });
      if (!profile) profile = accountingExportModule.defaultProfileFromTemplate(template);
    }
    if (!profile) return res.status(400).json({ error: "Provide a profile ({ columns: [...] }) or a templateId to derive one from a form template" });
    const result = await accountingExportModule.exportDocuments({ documents: body.documents, profile, format: body.format || "csv" });
    return sendAccountingExport(res, result, body.filename);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

app.get("/api/v1/accounting-export", async (req, res) => {
  try {
    const templateId = req.query.templateId || req.query.template;
    if (!templateId) return res.status(400).json({ error: "templateId query parameter is required" });
    const template = formTemplatesModule.getFormTemplate(String(templateId));
    if (!template) return res.status(404).json({ error: `Form template '${templateId}' not found` });
    const tenantId = String(req.query.tenantId || "default");
    const docs = documentRepoModule.repository.listDocuments(tenantId, { limit: 10000, offset: 0 });
    const documents = docs
      .filter((d) => d && d.metadata && d.metadata.extractedFields && (d.metadata.template === template.name || (template.key && d.metadata.templateKey === template.key)))
      .map((d) => ({ title: d.title, values: d.metadata.extractedFields }));
    if (!documents.length) return res.status(404).json({ error: `No documents with extracted fields found for template '${template.name}'` });
    const result = await accountingExportModule.exportDocuments({
      documents,
      profile: accountingExportModule.defaultProfileFromTemplate(template),
      format: req.query.format || "csv",
    });
    return sendAccountingExport(res, result, req.query.filename);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

/**
 * Full-text search (Bulk 6): run a query over one tenant's registered
 * documents (deleted excluded inside the search module). Unknown
 * tenants search as empty rather than erroring.
 */
function runDocumentSearch({ query, filters = {}, limit, offset }) {
  const tenantId = filters.tenantId || "default";
  const repository = documentRepoModule.repository;
  let docs = [];
  if (repository.getTenant(tenantId)) {
    docs = repository.listDocuments(tenantId, { limit: 10000, offset: 0 });
  }
  return fullTextSearch.searchDocuments(docs, { query, filters, limit, offset });
}

app.get("/api/v1/search", (req, res) => {
  try {
    const filters = {};
    for (const key of ["lang", "dateFrom", "dateTo", "template", "docType", "tenantId"]) {
      if (req.query[key]) filters[key] = String(req.query[key]);
    }
    const result = runDocumentSearch({ query: req.query.q, filters, limit: req.query.limit, offset: req.query.offset });
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

app.post("/api/v1/search/saved", (req, res) => {
  try {
    const savedSearch = fullTextSearch.savedSearchStore.create(req.body || {});
    return res.status(201).json({ savedSearch });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

app.get("/api/v1/search/saved", (req, res) => res.json({ savedSearches: fullTextSearch.savedSearchStore.list() }));

app.delete("/api/v1/search/saved/:id", (req, res) => {
  if (!fullTextSearch.savedSearchStore.remove(req.params.id)) {
    return res.status(404).json({ error: `Saved search '${req.params.id}' not found` });
  }
  return res.status(204).send();
});

app.post("/api/v1/search/saved/:id/run", (req, res) => {
  const savedSearch = fullTextSearch.savedSearchStore.get(req.params.id);
  if (!savedSearch) return res.status(404).json({ error: `Saved search '${req.params.id}' not found` });
  try {
    const result = runDocumentSearch({ query: savedSearch.query, filters: savedSearch.filters });
    return res.json({ savedSearch, ...result });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

// Optional local-dev convenience: when UI_DEV_API_KEY is set, seed this
// browser's API key (localStorage "sowftApiKey", read by js/api.js) so a
// loopback dev server works in the UI without manual key entry. Served
// only to loopback Host + loopback peer requests, never cached, and the
// env var is unset in real deployments. Without it this is an empty stub.
function isLoopbackPeer(req) {
  const remote = (req.socket && req.socket.remoteAddress) || "";
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

app.get("/js/dev-seed.js", (req, res) => {
  const devKey = process.env.UI_DEV_API_KEY;
  const host = req.hostname || "";
  const loopbackHost = host === "localhost" || host === "127.0.0.1" || host === "::1";
  res.type("application/javascript").setHeader("Cache-Control", "no-store");
  if (devKey && loopbackHost && isLoopbackPeer(req)) {
    res.send(`try{localStorage.setItem("sowftApiKey",${JSON.stringify(devKey)})}catch(e){}\n`);
  } else {
    res.send("/* no dev API key configured */\n");
  }
});

app.get("/", (req, res) => {
  const p = path.join(__dirname, "public", "ui", "index.html");
  if (fs.existsSync(p)) {
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/html").send(fs.readFileSync(p));
  } else {
    res.type("text/html").sendFile(path.join(__dirname, "views", "index.ejs"));
  }
});

// SPA fallback for deep linking — serve index.html for unknown GET paths
// that are not API endpoints. Hash-based client routing handles the rest.
app.get(/^(?!\/api|\/auth|\/health|\/version|\/text|\/ocr|\/legacy-form|\/uploads).*$/, (req, res) => {
  const p = path.join(__dirname, "public", "ui", "index.html");
  if (fs.existsSync(p)) {
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/html").send(fs.readFileSync(p));
  } else {
    res.status(404).json({ error: "Not found" });
  }
});

// Legacy frontend form (still available)
app.get("/legacy-form", (req, res) => {
  res.type("text/html").send(fs.readFileSync(path.join(__dirname, "views", "index.ejs")));
});

app.get("/api", (req, res) => {
  res.json({
    service: "multilingual-ocr-service",
    status: "running",
    version: "v1",
    mode: "default",
    endpoints: ["/health", "/health/live", "/health/ready", "/version", "/api/v1/health", "/api/v1/metrics", "/api/v1/metrics/prometheus", "/api/v1/usage", "/api/v1/engines/health", "/ocr", "/ocr/batch", "/ocr/zones/detect", "/ocr/form-extract", "/api/v1/paddle/status", "/api/v1/form-templates", "/api/v1/form-templates/detect", "/api/v1/form-templates/match", "/auth/config", "/auth/login", "/auth/register", "/auth/me", "/auth/logout", "/api/v1/ocr/zone-sets", "/text/arabic/normalize", "/text/arabic/analyze", "/text/french/normalize", "/text/french/analyze"],
    supportedLanguages: VALID_LANGUAGES,
    maxFileSize: `${MAX_FILE_SIZE / 1024 / 1024}MB`,
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "multilingual-ocr-service", timestamp: new Date().toISOString() });
});

app.get("/api/v1/health", (req, res) => {
  res.json({ status: "ok", service: "multilingual-ocr-service", version: "v1", mode: "default", timestamp: new Date().toISOString() });
});

// Liveness: process is up (never depends on downstream systems).
app.get("/health/live", (req, res) => {
  res.json({ status: "ok", service: "multilingual-ocr-service", timestamp: new Date().toISOString() });
});

// Readiness: accepting traffic (false while shutting down). Persistence
// mode is reported for orchestrator diagnostics; memory mode is ready.
app.get("/health/ready", (req, res) => {
  const ready = !serverShuttingDown;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "draining",
    service: "multilingual-ocr-service",
    timestamp: new Date().toISOString(),
    checks: {
      server: "up",
      persistence: persistenceManager ? "configured" : "memory",
    },
  });
});

// Build/version info for deployments and support diagnostics.
app.get("/version", (req, res) => {
  const pkg = require("./package.json");
  res.json({
    service: "multilingual-ocr-service",
    name: pkg.name,
    version: pkg.version,
    apiVersion: "v1",
    gitSha: process.env.GIT_SHA || process.env.BUILD_SHA || "unknown",
    node: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/v1/metrics/prometheus", (req, res) => {
  res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.send(ocrMetrics.toPrometheus());
});

app.get("/api/v1/usage", (req, res) => {
  const limit = Number.isFinite(Number(req.query.limit)) ? Math.min(Math.max(Number(req.query.limit), 1), 100) : 20;
  res.json(requestUsage.snapshot(limit));
});

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseJsonBodyField(value, field) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw httpError(400, `Invalid JSON in '${field}' field`);
  }
}

// Idempotency-Key replay cache for POST /ocr (in-memory, 10 min TTL,
// capped): same key + same file hash + lang + format replays the
// stored response with `Idempotency-Replayed: true` instead of re-OCR.
const ocrIdempotencyCache = new Map();
const OCR_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const OCR_IDEMPOTENCY_MAX = 200;

function wordsToTsv(words) {
  const lines = ["level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"];
  let lineNo = 1;
  let prevY = null;
  (words || []).forEach((w, i) => {
    const b = w.bbox || {};
    const y = typeof b.y0 === "number" ? b.y0 : 0;
    if (prevY !== null && Math.abs(y - prevY) > 50) lineNo += 1;
    prevY = y;
    const conf = Number.isFinite(w.confidence) ? Math.round(w.confidence) : -1;
    lines.push([5, w.page || 1, 1, 1, lineNo, i + 1, Math.round(b.x0 || 0), Math.round(b.y0 || 0), Math.round((b.x1 || 0) - (b.x0 || 0)), Math.round((b.y1 || 0) - (b.y0 || 0)), conf, String(w.text || "").replace(/[\t\r\n]+/g, " ")].join("\t"));
  });
  return lines.join("\n") + "\n";
}

function sendOcrResponse(req, res, response, { idemKey = null, words = null } = {}) {
  const format = String(req.body.format || req.query.format || "json").toLowerCase();
  const store = (contentType, body, disposition) => {
    if (!idemKey) return;
    if (ocrIdempotencyCache.size >= OCR_IDEMPOTENCY_MAX) {
      ocrIdempotencyCache.delete(ocrIdempotencyCache.keys().next().value);
    }
    ocrIdempotencyCache.set(idemKey, { expiresAt: Date.now() + OCR_IDEMPOTENCY_TTL_MS, contentType, body, disposition });
  };
  if (format === "txt") {
    const body = response.text || "";
    store("text/plain; charset=utf-8", body, 'attachment; filename="ocr.txt"');
    res.set({ "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": 'attachment; filename="ocr.txt"' });
    return res.send(body);
  }
  if (format === "tsv") {
    const body = wordsToTsv(words || (Array.isArray(response.words) ? response.words : []));
    store("text/tab-separated-values; charset=utf-8", body, 'attachment; filename="ocr.tsv"');
    res.set({ "Content-Type": "text/tab-separated-values; charset=utf-8", "Content-Disposition": 'attachment; filename="ocr.tsv"' });
    return res.send(body);
  }
  const body = JSON.stringify(response);
  store("application/json; charset=utf-8", body, null);
  res.set("Content-Type", "application/json; charset=utf-8");
  return res.send(body);
}

app.post("/ocr", uploadLimiter, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const formatError = validateImageFormat(req.file);
  if (formatError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: formatError });
  }

  const sizeError = validateFileSize(req.file);
  if (sizeError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: sizeError });
  }

  const contentError = await validateImageContent(req.file.path);
  if (contentError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: contentError });
  }

  const lang = req.body.lang || "eng";
  const langError = validateLanguage(lang);
  if (langError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: langError });
  }

  const psm = parsePsm(req.body.psm);
  if (psm === "invalid") {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: `Unsupported psm: ${req.body.psm}. Allowed: integer 0-13 (3 = automatic).` });
  }

  const convertNumerals = req.body.convertNumerals === "true";
  const normalizeHamza = req.body.normalizeHamza === "true";
  const normalizeTaMarbuta = req.body.normalizeTaMarbuta === "true";
  const normalizeAlifMaqsura = req.body.normalizeAlifMaqsura === "true";
  const normalizeTatweel = req.body.normalizeTatweel === "true";
  const removeDiacritics = req.body.removeDiacritics === "true";
  const applyOcrCorrections = req.body.applyOcrCorrections === "true";

  const ocrFormat = String(req.body.format || req.query.format || "json").toLowerCase();
  if (!["json", "txt", "tsv"].includes(ocrFormat)) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: `Unsupported format: ${ocrFormat}. Allowed: json, txt, tsv.` });
  }

  const arabicOptions = {
    convertNumerals,
    normalizeHamza,
    normalizeTaMarbuta,
    normalizeAlifMaqsura,
    normalizeTatweel,
    removeDiacritics,
    applyOcrCorrections,
  };

  let preprocessOptions;
  let postOptions;
  let zoneRequest = null;
  try {
    preprocessOptions = parseJsonBodyField(req.body.preprocess, "preprocess") || {};
    postOptions = parseJsonBodyField(req.body.postprocess, "postprocess") || {};
    if (req.body.zones === "auto") zoneRequest = { auto: true };
    else if (req.body.zones) zoneRequest = { zones: parseJsonBodyField(req.body.zones, "zones") };
    if (req.body.zoneSet) zoneRequest = { ...(zoneRequest || {}), zoneSet: String(req.body.zoneSet) };
  } catch (parseErr) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(parseErr.status || 400).json({ error: parseErr.message });
  }

  const jobToken = ocrMetrics.begin();
  try {
    let idemKey = null;
    const idemHeader = req.get("Idempotency-Key");
    if (idemHeader) {
      const fileHash = crypto.createHash("sha256").update(fs.readFileSync(req.file.path)).digest("hex");
      idemKey = `${idemHeader}:${fileHash}:${lang}:${ocrFormat}`;
      const hit = ocrIdempotencyCache.get(idemKey);
      if (hit && hit.expiresAt > Date.now()) {
        ocrMetrics.success(jobToken, null);
        res.set("Idempotency-Replayed", "true");
        res.set("Content-Type", hit.contentType);
        if (hit.disposition) res.set("Content-Disposition", hit.disposition);
        return res.send(hit.body);
      }
      if (hit) ocrIdempotencyCache.delete(idemKey);
    }
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (ext === ".pdf") {
      if (zoneRequest) {
        throw httpError(400, "Zones require a raster image upload; PDF uploads are OCR'd whole (embedded text, or scanned pages rasterised)");
      }
      const { response, metricConfidence, words } = await ocrPdf(req.file.path, lang, arabicOptions, postOptions, preprocessOptions, psm);
      ocrMetrics.success(jobToken, metricConfidence);
      const pdfDup = ocrDuplicates(req.file.path, response.text);
      response.duplicates = pdfDup.duplicates;
      const pdfValidation = attachValidation(response, { confidence: response.ocrMode === "raster" ? metricConfidence : null });
      const registeredPdf = await registerOcrDocument({
        title: req.file.originalname,
        lang,
        confidence: metricConfidence,
        text: response.text,
        docType: "ocr-pdf",
        metadata: { pages: response.pages, ocrMode: response.ocrMode, ...validationMetadata(pdfValidation.validation, pdfValidation.routing) },
        fingerprint: pdfDup.fingerprint,
      });
      const pdfReviewTaskId = maybeCreateReviewTask(registeredPdf && registeredPdf.id, pdfValidation.routing);
      if (pdfReviewTaskId) pdfValidation.routing.reviewTaskId = pdfReviewTaskId;
      sendOcrResponse(req, res, response, { idemKey, words });
    } else if (zoneRequest) {
      const fileBuffer = fs.readFileSync(req.file.path);
      let zones;
      try {
        zones = await zonesModule.resolveZones(fileBuffer, zoneRequest);
      } catch (zoneErr) {
        throw httpError(zoneErr.status || 400, zoneErr.message);
      }
      const zoneResults = [];
      for (const zone of zones) {
        const crop = await zonesModule.cropZone(fileBuffer, zone);
        const pre = await preprocessImageBuffer(crop, preprocessOptions);
        const zoneLang = zone.lang || lang;
        const zoneLangError = validateLanguage(zoneLang);
        if (zoneLangError) throw httpError(400, `Zone '${zone.name}': ${zoneLangError}`);
        const zoneResult = await api.runOcr(pre.buffer, zoneLang, psm);
        const zoneResponse = api.buildOcrResponse(zoneResult, zoneLang, arabicOptions, postOptions, {
          steps: pre.steps,
          skewAngle: pre.skewAngle,
          ...(psm != null ? { psm } : {}),
        });
        zoneResults.push({
          name: zone.name,
          page: zone.page,
          bounds: { x: zone.x, y: zone.y, width: zone.width, height: zone.height },
          ...zoneResponse,
        });
      }
      const assembled = zoneResults.map((z) => z.text).filter((t) => t && t.trim()).join("\n\n");
      const meanConfidence = zoneResults.length
        ? zoneResults.reduce((sum, z) => sum + (z.confidence || 0), 0) / zoneResults.length
        : 0;
      const full = api.buildOcrResponse(
        { text: assembled, confidence: meanConfidence, words: [] },
        lang,
        arabicOptions,
        { collapseWhitespace: postOptions.collapseWhitespace, extractEntities: postOptions.extractEntities }
      );
      full.words = zoneResults.reduce((sum, z) => sum + (z.words || 0), 0);
      full.text = assembled;
      full.zones = zoneResults;
      ocrMetrics.success(jobToken, meanConfidence);
      const zoneDup = ocrDuplicates(req.file.path, assembled);
      full.duplicates = zoneDup.duplicates;
      const zoneValidation = attachValidation(full, {
        confidence: Math.round(meanConfidence * 10) / 10,
        fieldConfidences: Object.fromEntries(zoneResults.map((z) => [z.name, z.confidence])),
        fieldThresholds: Object.fromEntries(zones.filter((z) => z.confidenceThreshold != null).map((z) => [z.name, z.confidenceThreshold])),
      });
      const registeredZone = await registerOcrDocument({ title: req.file.originalname, lang, confidence: Math.round(meanConfidence * 10) / 10, text: assembled, docType: "ocr-image", metadata: { zones: zoneResults.length, ...validationMetadata(zoneValidation.validation, zoneValidation.routing) }, fingerprint: zoneDup.fingerprint });
      const zoneReviewTaskId = maybeCreateReviewTask(registeredZone && registeredZone.id, zoneValidation.routing);
      if (zoneReviewTaskId) zoneValidation.routing.reviewTaskId = zoneReviewTaskId;
      sendOcrResponse(req, res, full, { idemKey, words: zoneResults.flatMap((z) => (Array.isArray(z.words) ? z.words : [])) });
    } else {
      const pre = await api.preprocessImageWithInfo(req.file.path, preprocessOptions);
      const result = await api.runOcr(pre.buffer, lang, psm);
      const response = api.buildOcrResponse(result, lang, arabicOptions, postOptions, {
        steps: pre.steps,
        skewAngle: pre.skewAngle,
        ...(psm != null ? { psm } : {}),
      });
      ocrMetrics.success(jobToken, response.confidence);
      const imgDup = ocrDuplicates(req.file.path, response.text);
      response.duplicates = imgDup.duplicates;
      const imgValidation = attachValidation(response, { confidence: response.confidence });
      const registeredImg = await registerOcrDocument({ title: req.file.originalname, lang, confidence: response.confidence, text: response.text, docType: "ocr-image", metadata: { ...validationMetadata(imgValidation.validation, imgValidation.routing) }, fingerprint: imgDup.fingerprint });
      const imgReviewTaskId = maybeCreateReviewTask(registeredImg && registeredImg.id, imgValidation.routing);
      if (imgReviewTaskId) imgValidation.routing.reviewTaskId = imgReviewTaskId;
      sendOcrResponse(req, res, response, { idemKey, words: result.words });
    }
  } catch (err) {
    ocrMetrics.failure(jobToken, err);
    console.error("OCR error:", err.message);
    if (err.status) {
      res.status(err.status).json({ error: err.message });
    } else if (err.message && err.message.includes("timeout")) {
      res.status(408).json({ error: "OCR processing timed out" });
    } else {
      res.status(500).json({ error: "OCR processing failed" });
    }
  } finally {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  }
});

app.post("/ocr/batch", uploadLimiter, upload.array("files", 10), async (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: "No files uploaded" });

  const lang = req.body.lang || "eng";
  const langError = validateLanguage(lang);
  if (langError) {
    for (const f of req.files) {
      if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
    }
    return res.status(400).json({ error: langError });
  }

  const psm = parsePsm(req.body.psm);
  if (psm === "invalid") {
    for (const f of req.files) {
      if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
    }
    return res.status(400).json({ error: `Unsupported psm: ${req.body.psm}. Allowed: integer 0-13 (3 = automatic).` });
  }

  const convertNumerals = req.body.convertNumerals === "true";
  const normalizeHamza = req.body.normalizeHamza === "true";
  const normalizeTaMarbuta = req.body.normalizeTaMarbuta === "true";
  const normalizeAlifMaqsura = req.body.normalizeAlifMaqsura === "true";
  const normalizeTatweel = req.body.normalizeTatweel === "true";
  const removeDiacritics = req.body.removeDiacritics === "true";
  const applyOcrCorrections = req.body.applyOcrCorrections === "true";

  const arabicOptions = {
    convertNumerals,
    normalizeHamza,
    normalizeTaMarbuta,
    normalizeAlifMaqsura,
    normalizeTatweel,
    removeDiacritics,
    applyOcrCorrections,
  };

  let preprocessOptions = {};
  let postOptions = {};
  try {
    preprocessOptions = parseJsonBodyField(req.body.preprocess, "preprocess") || {};
    postOptions = parseJsonBodyField(req.body.postprocess, "postprocess") || {};
  } catch (parseErr) {
    for (const f of req.files) {
      if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
    }
    return res.status(parseErr.status || 400).json({ error: parseErr.message });
  }

  const results = [];

  for (const file of req.files) {
    const jobToken = ocrMetrics.begin();
    const formatError = validateImageFormat(file);
    if (formatError) {
      ocrMetrics.failure(jobToken, new Error(formatError));
      results.push({ file: file.originalname, error: formatError });
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      continue;
    }

    const sizeError = validateFileSize(file);
    if (sizeError) {
      ocrMetrics.failure(jobToken, new Error(sizeError));
      results.push({ file: file.originalname, error: sizeError });
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      continue;
    }

    const contentError = await validateImageContent(file.path);
    if (contentError) {
      ocrMetrics.failure(jobToken, new Error(contentError));
      results.push({ file: file.originalname, error: contentError });
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      continue;
    }

    try {
      const ext = path.extname(file.originalname).toLowerCase();
      let response;
      let metricConfidence;
      if (ext === ".pdf") {
        const pdfResult = await ocrPdf(file.path, lang, arabicOptions, postOptions, preprocessOptions, psm);
        response = pdfResult.response;
        metricConfidence = pdfResult.metricConfidence;
      } else {
        const pre = await api.preprocessImageWithInfo(file.path, preprocessOptions);
        const result = await api.runOcr(pre.buffer, lang, psm);
        const processingInfo = { steps: pre.steps, skewAngle: pre.skewAngle, ...(psm != null ? { psm } : {}) };
        response = api.buildOcrResponse(result, lang, arabicOptions, postOptions, processingInfo);
        metricConfidence = response.confidence;
      }
      ocrMetrics.success(jobToken, metricConfidence);
      const batchDup = ocrDuplicates(file.path, response.text);
      response.duplicates = batchDup.duplicates;
      const batchValidation = attachValidation(response, { confidence: metricConfidence });
      const registeredBatch = await registerOcrDocument({
        title: file.originalname,
        lang,
        confidence: metricConfidence,
        text: response.text,
        docType: ext === ".pdf" ? "ocr-pdf" : "ocr-image",
        metadata: {
          source: "ocr-batch",
          ...(ext === ".pdf" ? { pages: response.pages, ocrMode: response.ocrMode } : {}),
          ...validationMetadata(batchValidation.validation, batchValidation.routing),
        },
        fingerprint: batchDup.fingerprint,
      });
      const batchReviewTaskId = maybeCreateReviewTask(registeredBatch && registeredBatch.id, batchValidation.routing);
      if (batchReviewTaskId) batchValidation.routing.reviewTaskId = batchReviewTaskId;
      results.push({ file: file.originalname, ...response });
    } catch (err) {
      ocrMetrics.failure(jobToken, err);
      console.error("Batch OCR error:", err.message);
      results.push({ file: file.originalname, error: "OCR processing failed" });
    } finally {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    }
  }

  res.json({ results, processed: results.length });
});

app.post("/ocr/zones/detect", uploadLimiter, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  try {
    const formatError = validateImageFormat(req.file);
    if (formatError) return res.status(400).json({ error: formatError });
    const sizeError = validateFileSize(req.file);
    if (sizeError) return res.status(400).json({ error: sizeError });
    const contentError = await validateImageContent(req.file.path);
    if (contentError) return res.status(400).json({ error: contentError });
    if (path.extname(req.file.originalname).toLowerCase() === ".pdf") {
      return res.status(400).json({ error: "Zone detection requires a raster image upload" });
    }
    const detected = await detectTextZones(fs.readFileSync(req.file.path));
    res.json(detected);
  } catch (err) {
    console.error("Zone detection error:", err.message);
    res.status(500).json({ error: "Zone detection failed" });
  } finally {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  }
});

app.post("/api/v1/ocr/zone-sets", (req, res) => {
  try {
    const zoneSet = zonesModule.createZoneSet(req.body || {});
    res.status(201).json({ zoneSet });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/v1/ocr/zone-sets", (req, res) => {
  res.json({ zoneSets: zonesModule.listZoneSets() });
});

app.get("/api/v1/ocr/zone-sets/export", (req, res) => {
  const includePredefined = req.query.includePredefined === "true";
  const zoneSets = zonesModule.listZoneSets()
    .filter((s) => includePredefined || !s.predefined)
    .map((s) => ({
      name: s.name,
      ...(s.description ? { description: s.description } : {}),
      ...(s.lang ? { lang: s.lang } : {}),
      ...(s.names ? { names: s.names } : {}),
      ...(s.category ? { category: s.category } : {}),
      zones: s.zones,
    }));
  res.json({ format: "sowft-zone-sets", version: 1, exportedAt: new Date().toISOString(), zoneSets });
});

app.post("/api/v1/ocr/zone-sets/import", (req, res) => {
  const items = bulkItems(req.body, "zoneSets");
  if (!items) return res.status(400).json({ error: "Expected { zoneSets: [...] }" });
  if (items.length > 100) return res.status(400).json({ error: "At most 100 zone sets per import" });
  res.status(201).json(bulkImport(items, (z) => zonesModule.createZoneSet(z)));
});

app.get("/api/v1/ocr/zone-sets/:id", (req, res) => {
  const zoneSet = zonesModule.getZoneSet(req.params.id);
  if (!zoneSet) return res.status(404).json({ error: "Zone set not found" });
  res.json({ zoneSet });
});

app.put("/api/v1/ocr/zone-sets/:id", (req, res) => {
  try {
    const zoneSet = zonesModule.updateZoneSet(req.params.id, req.body || {});
    if (!zoneSet) return res.status(404).json({ error: "Zone set not found" });
    res.json({ zoneSet });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.delete("/api/v1/ocr/zone-sets/:id", (req, res) => {
  try {
    if (!zonesModule.deleteZoneSet(req.params.id)) {
      return res.status(404).json({ error: "Zone set not found" });
    }
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  res.status(204).send();
});

// --- PaddleOCR-assisted form templates -------------------------------------
// PaddleOCR detects text boxes on a sample document; buildFormTemplate
// proposes fields; saved templates extract values from later documents.

app.get("/api/v1/paddle/status", async (req, res) => {
  const status = await paddleModule.paddleStatus({ refresh: req.query.refresh === "true" });
  res.json(status);
});

app.get("/api/v1/metrics", (req, res) => {
  res.json({ ...ocrMetrics.snapshot(), generatedAt: new Date().toISOString() });
});

app.get("/api/v1/engines/health", async (req, res) => {
  const paddle = await paddleModule.paddleStatus({ refresh: req.query.refresh === "true" });
  const loadedLanguages = [...workerPromises.keys()];
  res.json({
    tesseract: {
      engine: "tesseract",
      workers: loadedLanguages.map((lang) => ({ lang, state: busyLangs.has(lang) ? "busy" : "idle" })),
      loadedLanguages,
    },
    paddleocr: {
      engine: "paddleocr",
      available: paddle.available,
      version: paddle.version || null,
      python: paddle.python,
    },
    generatedAt: new Date().toISOString(),
  });
});

app.post("/api/v1/form-templates/detect", uploadLimiter, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  try {
    const formatError = validateImageFormat(req.file);
    if (formatError) return res.status(400).json({ error: formatError });
    const sizeError = validateFileSize(req.file);
    if (sizeError) return res.status(400).json({ error: sizeError });
    const contentError = await validateImageContent(req.file.path);
    if (contentError) return res.status(400).json({ error: contentError });
    if (path.extname(req.file.originalname).toLowerCase() === ".pdf") {
      return res.status(400).json({ error: "Form-template detection requires a raster image upload" });
    }
    const lang = String(req.body.lang || "eng").split("+")[0];
    if (!["eng", "ara", "fra"].includes(lang)) {
      return res.status(400).json({ error: `Unsupported paddle language: ${req.body.lang}. Allowed: eng, ara, fra.` });
    }
    const detected = await paddleModule.detectWithPaddle(fs.readFileSync(req.file.path), { lang });
    const proposal = paddleModule.buildFormTemplate(detected.detections, { width: detected.width, height: detected.height });
    proposal.source = { ...proposal.source, lang, engine: "paddleocr" };
    const detectedText = detected.detections.map((d) => d.text).join("\n");
    const suggestions = algerianTemplatesModule.matchTemplates(detectedText, { limit: 3, formTemplatesModule });
    const body = { proposal, page: { width: detected.width, height: detected.height }, detections: detected.detections.length, suggestions, matchedTemplate: suggestions[0] || null };
    if (req.body.save === "true") {
      const template = formTemplatesModule.createFormTemplateFromProposal({
        name: req.body.name,
        proposal,
        description: req.body.description,
        lang: req.body.lang,
      });
      return res.status(201).json({ ...body, template });
    }
    res.json(body);
  } catch (err) {
    console.error("Form template detection error:", err.message);
    if (err.status) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: "Form template detection failed" });
  } finally {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  }
});

app.post("/api/v1/form-templates", (req, res) => {
  try {
    const body = req.body || {};
    const template = body.proposal
      ? formTemplatesModule.createFormTemplateFromProposal({ name: body.name, proposal: body.proposal, description: body.description, lang: body.lang })
      : formTemplatesModule.createFormTemplate(body);
    res.status(201).json({ template });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/v1/form-templates", (req, res) => {
  res.json({ templates: formTemplatesModule.listFormTemplates() });
});

// Rank predefined Algerian templates against OCR text (anchors are
// trilingual: Arabic-only, French-only, bilingual AR-FR, or English
// headers all match). Registered before /:id so "match" is not an id.
app.post("/api/v1/form-templates/match", (req, res) => {
  const body = req.body || {};
  const text = typeof body.text === "string" ? body.text : (typeof req.query.text === "string" ? req.query.text : "");
  if (!text.trim()) return res.status(400).json({ error: "text is required" });
  const limit = Number.isFinite(Number(body.limit)) && Number(body.limit) > 0 ? Math.min(Number(body.limit), 21) : 5;
  const matches = algerianTemplatesModule.matchTemplates(text, { limit, formTemplatesModule });
  res.json({ matches });
});

// Bulk export/import for migration between instances. Export excludes
// seeded predefined templates unless includePredefined=true; import
// validates every item, skips name duplicates, and never honours a
// client-supplied predefined flag. Registered before /:id routes.
function bulkImport(items, createFn) {
  const created = [];
  const skipped = [];
  const errors = [];
  for (const item of items) {
    const name = item && typeof item.name === "string" ? item.name : "(unnamed)";
    try {
      const made = createFn({ ...item, predefined: false });
      created.push({ id: made.id, name: made.name });
    } catch (err) {
      if (/already exists/.test(err.message)) skipped.push(name);
      else errors.push({ name, error: err.message });
    }
  }
  return { created, skipped, errors };
}
function bulkItems(body, key) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body && body[key])) return body[key];
  if (Array.isArray(body && body.data && body.data[key])) return body.data[key];
  return null;
}

app.get("/api/v1/form-templates/export", (req, res) => {
  const includePredefined = req.query.includePredefined === "true";
  const templates = formTemplatesModule.listFormTemplates()
    .filter((t) => includePredefined || !t.predefined)
    .map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      ...(t.lang ? { lang: t.lang } : {}),
      ...(t.names ? { names: t.names } : {}),
      ...(t.descriptions ? { descriptions: t.descriptions } : {}),
      ...(t.anchors ? { anchors: t.anchors } : {}),
      ...(t.category ? { category: t.category } : {}),
      fields: t.fields,
    }));
  res.json({ format: "sowft-form-templates", version: 1, exportedAt: new Date().toISOString(), templates });
});

app.post("/api/v1/form-templates/import", (req, res) => {
  const items = bulkItems(req.body, "templates");
  if (!items) return res.status(400).json({ error: "Expected { templates: [...] }" });
  if (items.length > 100) return res.status(400).json({ error: "At most 100 templates per import" });
  res.status(201).json(bulkImport(items, (t) => formTemplatesModule.createFormTemplate(t)));
});

app.get("/api/v1/form-templates/:id", (req, res) => {
  const template = formTemplatesModule.getFormTemplate(req.params.id);
  if (!template) return res.status(404).json({ error: "Form template not found" });
  res.json({ template });
});

app.put("/api/v1/form-templates/:id", (req, res) => {
  try {
    const template = formTemplatesModule.updateFormTemplate(req.params.id, req.body || {});
    if (!template) return res.status(404).json({ error: "Form template not found" });
    res.json({ template });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.delete("/api/v1/form-templates/:id", (req, res) => {
  try {
    if (!formTemplatesModule.deleteFormTemplate(req.params.id)) {
      return res.status(404).json({ error: "Form template not found" });
    }
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  res.status(204).send();
});

app.post("/ocr/form-extract", uploadLimiter, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const cleanup = () => { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); };
  let jobToken = null;
  try {
    const formatError = validateImageFormat(req.file);
    if (formatError) { cleanup(); return res.status(400).json({ error: formatError }); }
    const sizeError = validateFileSize(req.file);
    if (sizeError) { cleanup(); return res.status(400).json({ error: sizeError }); }
    const contentError = await validateImageContent(req.file.path);
    if (contentError) { cleanup(); return res.status(400).json({ error: contentError }); }
    if (path.extname(req.file.originalname).toLowerCase() === ".pdf") {
      cleanup();
      return res.status(400).json({ error: "Form extraction requires a raster image upload; PDF uploads use embedded-text extraction" });
    }

    let template = null;
    let matchedTemplate = null;
    const templateRef = req.body.templateId || req.body.template;
    const autoMatch = req.body.autoMatch === "true" || templateRef === "auto";
    if (templateRef && templateRef !== "auto") {
      template = formTemplatesModule.getFormTemplate(String(templateRef));
      if (!template) {
        cleanup();
        return res.status(404).json({ error: `Form template '${templateRef}' not found` });
      }
    } else if (req.body.templateJson) {
      try {
        const inline = parseJsonBodyField(req.body.templateJson, "templateJson");
        template = { name: inline.name || "inline", fields: formTemplatesModule.validateFields(inline.fields) };
      } catch (parseErr) {
        cleanup();
        return res.status(parseErr.status || 400).json({ error: parseErr.message });
      }
    } else if (!autoMatch) {
      cleanup();
      return res.status(400).json({ error: "Provide templateId (saved template), templateJson (inline fields), or autoMatch=true (match a predefined Algerian template from the OCR text)" });
    }

    const lang = req.body.lang || (template && template.lang) || (autoMatch ? "ara+fra+eng" : "eng");
    const langError = validateLanguage(lang);
    if (langError) { cleanup(); return res.status(400).json({ error: langError }); }

    const fileBuffer = fs.readFileSync(req.file.path);
    const meta = await sharp(fileBuffer).metadata();
    if (!meta.width || !meta.height) throw new Error("Could not read image dimensions");
    // Full-page OCR on the untouched raster so word boxes stay in
    // template coordinates (no resize/rotate/padding distortion).
    jobToken = ocrMetrics.begin();
    const result = await api.runOcr(fileBuffer, lang);
    if (!template && autoMatch) {
      const matches = algerianTemplatesModule.matchTemplates(result.text || "", { limit: 1, formTemplatesModule });
      if (!matches.length) {
        ocrMetrics.success(jobToken, result.confidence || 0);
        cleanup();
        return res.status(400).json({ error: "No predefined Algerian template matched the OCR text" });
      }
      matchedTemplate = matches[0];
      template = formTemplatesModule.getFormTemplate(matchedTemplate.name)
        || algerianTemplatesModule.getCatalogTemplate(matchedTemplate.key);
    }
    const extracted = algerianTemplatesModule.enrichExtracted(
      template,
      paddleModule.extractFields(template, result.words || [], { width: meta.width, height: meta.height })
    );
    ocrMetrics.success(jobToken, result.confidence || 0);
    const formDup = ocrDuplicates(req.file.path, result.text || "");
    const formHolder = { text: result.text || "" };
    const formValidation = attachValidation(formHolder, {
      fields: extracted.values,
      confidence: result.confidence || 0,
      fieldConfidences: Object.fromEntries(extracted.fields.filter((f) => f.found).map((f) => [f.name, f.confidence])),
      fieldThresholds: Object.fromEntries((template.fields || []).filter((f) => f.confidenceThreshold != null).map((f) => [f.name, f.confidenceThreshold])),
    });
    const registeredForm = await registerOcrDocument({
      title: req.file.originalname,
      lang,
      confidence: result.confidence || 0,
      text: result.text || "",
      docType: template.predefined ? (template.key || "predefined") : "form",
      metadata: { source: "form-extract", template: template.name, category: template.category || null, templateKey: template.key || null, extractedFields: extracted.values, ...validationMetadata(formValidation.validation, formValidation.routing) },
      fingerprint: formDup.fingerprint,
    });
    const formReviewTaskId = maybeCreateReviewTask(registeredForm && registeredForm.id, formValidation.routing);
    if (formReviewTaskId) formValidation.routing.reviewTaskId = formReviewTaskId;
    res.json({
      template: { id: template.id || null, name: template.name, key: template.key || null, category: template.category || null, predefined: !!template.predefined },
      ...(matchedTemplate ? { matchedTemplate } : {}),
      lang,
      text: result.text || "",
      confidence: result.confidence || 0,
      values: extracted.values,
      fields: extracted.fields,
      duplicates: formDup.duplicates,
      validation: formValidation.validation,
      routing: formValidation.routing,
    });
  } catch (err) {
    if (jobToken) ocrMetrics.failure(jobToken, err);
    console.error("Form extraction error:", err.message);
    if (err.status) res.status(err.status).json({ error: err.message });
    else if (err.message && err.message.includes("timeout")) res.status(408).json({ error: "OCR processing timed out" });
    else res.status(500).json({ error: "Form extraction failed" });
  } finally {
    cleanup();
  }
});

app.post("/text/detect-language", textLimiter, express.text({ type: "text/plain", limit: "1mb" }), (req, res) => {
  const text = typeof req.body === "string" ? req.body : "";
  if (!text.trim()) return res.status(400).json({ error: "No text provided" });
  const arabicChars = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const latinChars = (text.match(/[A-Za-z]/g) || []).length;
  const accentedChars = (text.match(/[àâäéèêëîïôöùûüÿç]/gi) || []).length;
  const tokens = text.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  const frStop = new Set(["le", "la", "les", "de", "des", "du", "et", "est", "une", "un", "au", "aux", "pour", "dans", "sur", "qui", "que", "pas", "plus", "avec", "vous", "nous", "bonjour", "merci", "français", "texte"]);
  const enStop = new Set(["the", "a", "an", "and", "is", "are", "of", "to", "in", "on", "for", "with", "you", "we", "this", "that", "hello", "thank", "thanks", "english", "text"]);
  const frenchHits = tokens.filter((t) => frStop.has(t)).length;
  const englishHits = tokens.filter((t) => enStop.has(t)).length;
  const totalScript = arabicChars + latinChars;
  const arabicShare = totalScript ? arabicChars / totalScript : 0;
  const latinShare = totalScript ? latinChars / totalScript : 0;
  let language = "unknown";
  if (arabicChars > 0 && latinChars > 0 && arabicShare > 0.2 && latinShare > 0.2) language = "mixed";
  else if (arabicChars > 0 && arabicShare >= latinShare) language = "ara";
  else if (latinChars > 0 && (frenchHits > englishHits || accentedChars >= 3)) language = "fra";
  else if (latinChars > 0) language = "eng";
  res.json({
    language,
    containsArabic: containsArabic(text),
    containsFrench: containsFrench(text),
    direction: language === "ara" || language === "mixed" ? detectTextDirection(text) : "ltr",
    scores: { arabicChars, latinChars, accentedChars, frenchStopwordHits: frenchHits, englishStopwordHits: englishHits },
  });
});

app.post("/text/arabic/normalize", textLimiter, express.text({ type: "text/plain", limit: "1mb" }), (req, res) => {
  const text = req.body || "";
  const query = req.query;

  const convertNumerals = query.convertNumerals === "true";
  const normalizeHamza = query.normalizeHamza === "true";
  const normalizeTaMarbuta = query.normalizeTaMarbuta === "true";
  const normalizeAlifMaqsura = query.normalizeAlifMaqsura === "true";
  const normalizeTatweel = query.normalizeTatweel === "true";
  const removeDiacritics = query.removeDiacritics === "true";
  const applyOcrCorrections = query.applyOcrCorrections === "true";

  const pipeline = processArabicPipeline(text, {
    normalizeHamza,
    normalizeTaMarbuta,
    normalizeAlifMaqsura,
    normalizeTatweel,
    removeDiacritics,
    convertNumerals,
    applyOcrCorrections,
  });

  res.json({
    ...pipeline,
    language: "ara",
  });
});

app.post("/text/arabic/analyze", textLimiter, express.text({ type: "text/plain", limit: "1mb" }), (req, res) => {
  const text = req.body || "";
  const query = req.query;

  const normalizeHamza = query.normalizeHamza === "true";
  const normalizeTaMarbuta = query.normalizeTaMarbuta === "true";
  const normalizeAlifMaqsura = query.normalizeAlifMaqsura === "true";
  const normalizeTatweel = query.normalizeTatweel === "true";
  const removeDiacritics = query.removeDiacritics === "true";

  const pipeline = processArabicPipeline(text, {
    normalizeHamza,
    normalizeTaMarbuta,
    normalizeAlifMaqsura,
    normalizeTatweel,
    removeDiacritics,
  });

  const tokens = tokenizeArabicText(pipeline.normalizedText);
  const wordFrequency = {};
  for (const token of tokens) {
    wordFrequency[token] = (wordFrequency[token] || 0) + 1;
  }
  const sortedFrequency = Object.entries(wordFrequency)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([word, count]) => ({ word, count }));

  res.json({
    ...pipeline,
    language: "ara",
    wordFrequency: sortedFrequency,
    morphologicalHints: pipeline.morphologicalHints,
    summary: pipeline.summary,
    complexity: pipeline.complexity,
  });
});

app.post("/text/french/normalize", textLimiter, express.text({ type: "text/plain", limit: "1mb" }), (req, res) => {
  const text = req.body || "";
  const query = req.query;
  const accentMode = query.accentMode || "default";

  const pipeline = processFrenchPipeline(text, { accentMode });

  res.json({
    ...pipeline,
    language: "fra",
  });
});

app.post("/text/french/analyze", textLimiter, express.text({ type: "text/plain", limit: "1mb" }), (req, res) => {
  const text = req.body || "";
  const query = req.query;
  const accentMode = query.accentMode || "default";

  const pipeline = processFrenchPipeline(text, { accentMode });

  res.json({
    ...pipeline,
    language: "fra",
  });
});

// Mount automation platform routes under /api/v1 (real existing routes)
const automationModule = require("./src/modules/automation/api/routes");
const { setEngine } = automationModule;
const automationRouter = automationModule.router;
const { PipelineEngine } = require("./src/modules/automation/engine");
const automationEngine = new PipelineEngine({});
setEngine(automationEngine);
automationModule.seedDefaultPipelines();

// Require domain singletons (needed by loadAll and the write-through boundary).
const documentRepoModule = require("./src/modules/document-repository/http-adapter");
const reviewWorkstation = require("./src/modules/review-workstation");

// SQLite persistence (enabled via PERSISTENCE_ENABLED=true or DATABASE_PATH)
// When PERSISTENCE_REQUIRED=true, startup fails hard if the DB cannot be opened/restored.
// Phase 4C.1: PostgreSQL is used ONLY when explicitly selected
// (PERSISTENCE_BACKEND=postgres + POSTGRES_ENABLED=true); the SQLite path
// below is byte-for-byte the Phase 4B.2 behavior.
let persistenceManager = null;
const requirePersistence = process.env.PERSISTENCE_REQUIRED === "true";
const isPostgresPersistence = (() => {
  try {
    const { createPersistenceManager } = require("./src/modules/persistence");
    persistenceManager = createPersistenceManager({ requirePersistence });
    return persistenceManager && persistenceManager.backend === "postgres";
  } catch (e) {
    if (requirePersistence) {
      console.error("Persistence initialization FAILED (required):", e.message);
      throw e;
    }
    console.warn("Persistence initialization skipped:", e.message);
    return false;
  }
})();
let persistenceReadyPromise = null;
if (persistenceManager && isPostgresPersistence) {
  persistenceReadyPromise = (async () => {
    await persistenceManager.open();
    await persistenceManager.loadAll({
      repository: documentRepoModule.repository,
      workflow: reviewWorkstation.workflow,
      correctionStore: reviewWorkstation.store,
      auditTrail: reviewWorkstation.audit,
    });
  })();
  persistenceReadyPromise.catch((e) => {
    console.error("PostgreSQL persistence initialization FAILED:", e.message);
    if (requirePersistence) process.exit(1);
  });
} else if (persistenceManager) {
  try {
    persistenceManager.open();
    // Load state on startup (no-op for NullPersistenceManager)
    persistenceManager.loadAll({
      repository: documentRepoModule.repository,
      workflow: reviewWorkstation.workflow,
      correctionStore: reviewWorkstation.store,
      auditTrail: reviewWorkstation.audit,
    });
  } catch (e) {
    if (requirePersistence) {
      console.error("Persistence initialization FAILED (required):", e.message);
      throw e;
    }
    console.warn("Persistence initialization skipped:", e.message);
  }
}

// Write-through persistence: flush state durably before mutation responses are sent.
// Mounted before routes so res.send/res.json are patched first. Reads (GET/HEAD)
// and NullPersistenceManager are unaffected.
const { createWriteThroughMiddleware } = require("./src/modules/persistence/write-through");
let durabilityMiddleware = null;
if (persistenceManager && isPostgresPersistence) {
  const { createPostgresDurableMiddleware } = require("./src/modules/persistence/postgres/durable-boundary");
  durabilityMiddleware = createPostgresDurableMiddleware({
    persistenceManager,
    repository: documentRepoModule.repository,
    workflow: reviewWorkstation.workflow,
    correctionStore: reviewWorkstation.store,
    auditTrail: reviewWorkstation.audit,
    readyPromise: persistenceReadyPromise,
  });
  app.use(durabilityMiddleware);
} else if (persistenceManager) {
  durabilityMiddleware = createWriteThroughMiddleware({
    persistenceManager,
    repository: documentRepoModule.repository,
    workflow: reviewWorkstation.workflow,
    correctionStore: reviewWorkstation.store,
    auditTrail: reviewWorkstation.audit,
  });
  app.use(durabilityMiddleware);
}

// --- Local user accounts (login/register for the bundled UI) ---
function bearerToken(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  return match ? match[1] : null;
}
function sessionPayload(record) {
  return {
    token: userStore.createSession(record),
    apiKey: record.apiKey,
    user: userStore.publicUser(record),
  };
}
app.get("/auth/config", (req, res) => {
  const { MIN_PASSWORD_LENGTH, USERNAME_RE } = require("./src/modules/auth/user-store");
  res.json({
    enabled: true,
    registration: true,
    seedUsers: userStore.listSeedUsers(),
    passwordPolicy: {
      minLength: MIN_PASSWORD_LENGTH,
      usernamePattern: USERNAME_RE.source,
      usernameMinLength: 3,
      usernameMaxLength: 32,
    },
  });
});
app.post("/auth/login", textLimiter, (req, res) => {
  const { username, password } = req.body || {};
  const record = userStore.authenticate(username, password);
  if (!record) return res.status(401).json({ error: "Invalid username or password" });
  res.json(sessionPayload(record));
});
app.post("/auth/register", textLimiter, (req, res) => {
  try {
    const record = userStore.register(req.body || {});
    res.status(201).json(sessionPayload(record));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});
app.get("/auth/me", (req, res) => {
  const record = userStore.getSessionUser(bearerToken(req)) || userStore.findByApiKey(req.headers["x-api-key"]);
  if (!record) return res.status(401).json({ error: "Not authenticated" });
  res.json({ user: userStore.publicUser(record), apiAccess: Boolean(roleEnvKey(record.role)) });
});
app.post("/auth/logout", (req, res) => {
  const token = bearerToken(req);
  if (token) userStore.destroySession(token);
  res.status(204).end();
});

// Own-session inventory (token prefixes only) + revoke by prefix,
// for enterprise session hygiene ("sign out everywhere" per device).
app.get("/auth/sessions", (req, res) => {
  const token = bearerToken(req);
  const record = userStore.getSessionUser(token);
  if (!record) return res.status(401).json({ error: "Not authenticated" });
  res.json({ sessions: userStore.listSessionsForUser(record.id, token) });
});
app.delete("/auth/sessions/:prefix", (req, res) => {
  const record = userStore.getSessionUser(bearerToken(req));
  if (!record) return res.status(401).json({ error: "Not authenticated" });
  const revoked = userStore.revokeSessionsByPrefix(record.id, String(req.params.prefix || ""));
  if (!revoked) return res.status(404).json({ error: "Session not found" });
  res.status(204).end();
});

// Mount routes (preserve original precedence order).
// Local-account key translation: a signed-in UI sends the user's own
// apiKey (sk_...); map it to the RBAC-assigned env key for the user's
// exact role so existing auth/RBAC stays authoritative. Runs BEFORE the
// dev shim below (which would otherwise overwrite the unconfigured user
// key with the dev key); translated keys count as configured there.
// Unknown keys pass through untouched.
app.use("/api/v1", (req, res, next) => {
  if (!req.headers.authorization) {
    const presented = req.headers["x-api-key"];
    const record = typeof presented === "string" && presented
      ? userStore.findByApiKey(presented) || userStore.getSessionUser(presented)
      : null;
    if (record) {
      const envKey = roleEnvKey(record.role);
      if (envKey) req.headers["x-api-key"] = envKey;
      req.sessionUser = userStore.publicUser(record);
    }
  }
  next();
});
// Dev-only shim (same loopback gate as /js/dev-seed.js): when
// UI_DEV_API_KEY is set and a loopback browser's request carries no
// credential, or carries a key that is not configured on this server
// (stale/wrong key saved in the browser), fill in the dev key so
// downstream auth passes. This covers already-open tabs that never
// reloaded to pick up the seed. Configured keys are never overridden
// (a valid low-privilege key still gets RBAC-denied downstream), and
// Bearer credentials are left alone; unset env = shim inactive.
app.use("/api/v1", (req, res, next) => {
  const devKey = process.env.UI_DEV_API_KEY;
  if (devKey && !req.headers.authorization && isLoopbackPeer(req)) {
    const host = req.hostname || "";
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
      const presented = req.headers["x-api-key"];
      const configured = (process.env.API_KEYS || "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
      const presentedIsConfigured =
        typeof presented === "string" && presented.length > 0 && configured.includes(presented);
      if (!presentedIsConfigured) req.headers["x-api-key"] = devKey;
    }
  }
  next();
});
app.use("/api/v1", automationRouter);

// Mount Document Repository routes under /api/v1
app.use("/api/v1", documentRepoModule.router);

// Mount Review Workstation routes under /api/v1
const reviewRouterModule = require("./src/modules/review-workstation/http-adapter");
app.use("/api/v1", reviewRouterModule.router);

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  console.error("Unhandled error:", err.message);
  res.status(500).json({ error: "Internal server error" });
});

function gracefulShutdown() {
  serverShuttingDown = true;
  console.log("Received shutdown signal, draining...");
  // Persist state before closing
  if (persistenceManager) {
    try {
      const revWorkstation = require("./src/modules/review-workstation");
      persistenceManager.saveAll({
        repository: documentRepoModule.repository,
        workflow: revWorkstation.workflow,
        correctionStore: revWorkstation.store,
        auditTrail: revWorkstation.audit,
      });
      console.log("State persisted to SQLite");
    } catch (e) {
      console.error("Failed to persist state:", e.message);
    }
  }
  app.close(() => {
    console.log("HTTP server closed");
    if (scheduler) {
      scheduler.terminate();
    }
  });
  setTimeout(() => {
    console.error("Forced shutdown due to timeout");
    process.exit(1);
  }, 10000);
}

let postgresShutdownStarted = false;
let httpServer = null;
async function gracefulShutdownPostgres() {
  if (postgresShutdownStarted) return;
  postgresShutdownStarted = true;
  serverShuttingDown = true;
  console.log("Received shutdown signal, draining (PostgreSQL)...");
  const force = setTimeout(() => {
    console.error("Forced shutdown due to timeout");
    process.exit(1);
  }, 10000);
  try {
    const revWorkstation = require("./src/modules/review-workstation");
    const results = await persistenceManager.saveAll({
      repository: documentRepoModule.repository,
      workflow: revWorkstation.workflow,
      correctionStore: revWorkstation.store,
      auditTrail: revWorkstation.audit,
    });
    console.log("State persisted to PostgreSQL:", JSON.stringify(results));
  } catch (e) {
    console.error("Failed to persist state to PostgreSQL:", e.message);
  }
  try { await persistenceManager.close(); } catch (e) { /* ignore */ }
  const finish = () => {
    console.log("HTTP server closed");
    if (scheduler) {
      scheduler.terminate();
    }
    clearTimeout(force);
  };
  if (httpServer) httpServer.close(finish);
  else finish();
}

process.on("SIGTERM", isPostgresPersistence ? gracefulShutdownPostgres : gracefulShutdown);
process.on("SIGINT", isPostgresPersistence ? gracefulShutdownPostgres : gracefulShutdown);

module.exports = { app, ...api };

if (require.main === module) {
  if (process.env.NODE_ENV === "production") {
    const problems = validateProductionSecrets();
    if (problems.length) {
      console.error(`Refusing to start in production: ${problems.join("; ")}`);
      process.exit(1);
    }
  }
  httpServer = app.listen(PORT, () => {
    console.log(`OCR service running on http://localhost:${PORT}`);
    const hotFolder = getHotFolderService();
    if (hotFolder) {
      hotFolder.start();
      const s = hotFolder.status();
      console.log(`Hot folder watching ${s.directory} (poll ${s.pollIntervalMs}ms, stable ${s.stableMs}ms, done: ${s.doneDir}, error: ${s.errorDir})`);
    }
  });
}
