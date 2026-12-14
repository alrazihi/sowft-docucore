/**
 * @fileoverview Modular OCR service entry point — wires contracts, profiles, DI,
 * ingestion, validation, preprocessing, engines, pipeline, serialization, storage
 * and versioned /api/v1 routes. Legacy app.js routes are untouched.
 * Parity blocks (bundled-UI serving, /auth/* local accounts with key
 * translation + dev shim, health/version/metrics/usage probes,
 * production secret validation) mirror app.js so the UI and auth
 * flows run identically on either entry point; see
 * tests/modular-parity.test.js.
 * @module app.modular
 */
const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const { makeOcrController } = require("./api/v1/controllers/ocrController");
const { createEngine } = require("./src/modules/engines/factory");
const { ConfigurationProfiles } = require("./src/config/profiles");
const { makeDiContainer } = require("./src/config/di");
const { DocumentIngestion } = require("./src/modules/ingestion/ingestion");
const { FileValidator } = require("./src/modules/validation/validator");
const { OcrPipeline } = require("./src/modules/pipeline/pipeline");
const { createUserStore } = require("./src/modules/auth/user-store");
const { createOcrMetrics, createRequestUsage } = require("./src/modules/ocr-processing/metrics");
const paddleModule = require("./src/modules/ocr-processing/paddle");

// Local user accounts (parity with app.js): seeded demo logins plus
// register/login sessions. Per-user apiKeys are translated to the
// RBAC-assigned env key for the user's exact role before the
// automation/document/review routers run (see middleware below), so
// the existing API-key/RBAC machinery stays authoritative on both
// entry points.
const userStore = createUserStore();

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

// Operations parity with app.js: OCR job metrics, per-route usage
// counters, readiness draining flag, and production secret checks.
const ocrMetrics = createOcrMetrics();
const requestUsage = createRequestUsage();
let serverShuttingDown = false;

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

const app = express();

const PORT = parseInt(process.env.PORT || "5001", 10);
const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE || "10485760", 10);
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX || "20", 10);
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || "900000", 10);
const CORS_ORIGINS = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
  : ["http://localhost:3000", "http://localhost:5000"];

const ALLOWED_EXTENSIONS = [".png", ".jpg", ".jpeg", ".tiff", ".bmp", ".pdf"];
const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/tiff", "image/bmp", "image/x-bmp", "image/x-ms-bmp"];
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

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, "uploads");
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `modular-ocr-${Date.now()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTENSIONS.includes(ext)) cb(null, true);
    else cb(new Error("Unsupported file type"), false);
  },
});

function validateImageFormat(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return `Unsupported file extension: ${ext}`;
  }
  if (file.mimetype && !ALLOWED_IMAGE_TYPES.includes(file.mimetype) && file.mimetype !== "application/pdf") {
    return `Unsupported MIME type: ${file.mimetype}`;
  }
  return null;
}

async function validateImageContent(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return null;
  const sharp = require("sharp");
  const { isBmp, decodeBmpToPng } = require("./src/modules/ocr-processing/bmp");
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
    if (!metadata.format) return "Unable to determine image format";
    return null;
  } catch {
    return "File content is not a valid image";
  }
}

function validateLanguage(lang) {
  if (!VALID_LANGUAGES.includes(lang)) {
    return `Unsupported language: ${lang}`;
  }
  return null;
}

function buildEngineFactory() {
  return {
    resolve: (req, profile) => {
      const engineName = (profile && profile.engine) || "tesseract.js";
      try {
        return createEngine(engineName, { timeoutMs: (profile && profile.ocr && profile.ocr.timeoutMs) || 120000 });
      } catch {
        return null;
      }
    },
  };
}

function isLoopbackPeer(req) {
  const remote = (req.socket && req.socket.remoteAddress) || "";
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

// --- Bundled UI serving (parity with app.js) ---
// The modular entry previously served no UI at all, so the login flow
// and UI screens could not run against it. Static assets are served
// from public/ui with no-cache on code files (same rule as app.js) so
// browsers revalidate after UI fixes instead of running stale JS.
app.use(express.static(path.join(__dirname, "public", "ui"), {
  setHeaders(res, filePath) {
    if (/\.(js|css|html)$/.test(filePath)) res.setHeader("Cache-Control", "no-cache");
  },
}));

// Optional local-dev convenience: when UI_DEV_API_KEY is set, seed this
// browser's API key (localStorage "sowftApiKey", read by js/api.js) so a
// loopback dev server works in the UI without manual key entry. Served
// only to loopback Host + loopback peer requests, never cached.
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

app.get("/api", (req, res) => {
  res.json({
    service: "multilingual-ocr-service",
    status: "running",
    version: "v1",
    mode: "modular",
    endpoints: ["/health", "/health/live", "/health/ready", "/version", "/api/v1/health", "/api/v1/metrics", "/api/v1/metrics/prometheus", "/api/v1/usage", "/api/v1/engines/health", "/api/v1/ocr", "/auth/config", "/auth/login", "/auth/register", "/auth/me", "/auth/logout", "/auth/sessions"],
    supportedLanguages: VALID_LANGUAGES,
    maxFileSize: `${MAX_FILE_SIZE / 1024 / 1024}MB`,
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "multilingual-ocr-service", timestamp: new Date().toISOString() });
});

// Liveness: process is up (never depends on downstream systems).
app.get("/health/live", (req, res) => {
  res.json({ status: "ok", service: "multilingual-ocr-service", timestamp: new Date().toISOString() });
});

// Readiness: accepting traffic (false while shutting down). The
// modular bootstrap wires no persistence manager, so persistence is
// reported as in-memory here.
app.get("/health/ready", (req, res) => {
  const ready = !serverShuttingDown;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "draining",
    service: "multilingual-ocr-service",
    timestamp: new Date().toISOString(),
    checks: {
      server: "up",
      persistence: "memory",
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
    mode: "modular",
    gitSha: process.env.GIT_SHA || process.env.BUILD_SHA || "unknown",
    node: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/v1/metrics", (req, res) => {
  res.json({ ...ocrMetrics.snapshot(), generatedAt: new Date().toISOString() });
});

app.get("/api/v1/metrics/prometheus", (req, res) => {
  res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.send(ocrMetrics.toPrometheus());
});

app.get("/api/v1/usage", (req, res) => {
  const limit = Number.isFinite(Number(req.query.limit)) ? Math.min(Math.max(Number(req.query.limit), 1), 100) : 20;
  res.json(requestUsage.snapshot(limit));
});

app.get("/api/v1/engines/health", async (req, res) => {
  const paddle = await paddleModule.paddleStatus({ refresh: req.query.refresh === "true" });
  // Modular engines are created per request by the factory; there are
  // no resident Tesseract workers to report (unlike app.js workers).
  res.json({
    tesseract: {
      engine: "tesseract",
      workers: [],
      loadedLanguages: [],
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

// Own-session inventory (token prefixes only) + revoke by prefix.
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

// Local-account key translation: a signed-in UI sends the user's own
// apiKey (sk_...); map it to the RBAC-assigned env key for the user's
// exact role so existing auth/RBAC stays authoritative. Runs BEFORE
// the dev shim below (which would otherwise overwrite the unconfigured
// user key with the dev key); translated keys count as configured
// there. Unknown keys pass through untouched. Registered here, before
// bootstrap() mounts the /api/v1 routers, to preserve that precedence.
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
// downstream auth passes. Configured keys are never overridden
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

async function bootstrap() {
  const profiles = new ConfigurationProfiles();
  profiles.register("default", {});
  profiles.register("arabic", { lang: "ara", arabic: { applyOcrCorrections: true } });
  profiles.register("french", { lang: "fra", french: { accentMode: "default" } });

  const container = makeDiContainer({
    profiles,
    engineFactory: buildEngineFactory(),
  });

  const ingestion = new DocumentIngestion({ allowedExtensions: ALLOWED_EXTENSIONS });
  const validator = new FileValidator({
    allowedImageTypes: ALLOWED_IMAGE_TYPES,
    maxFileSize: MAX_FILE_SIZE,
    minFileSize: 1024,
  });
  container.registerInstance("fileValidator", validator);
  container.registerInstance("documentIngestion", ingestion);

  const pipeline = new OcrPipeline(container);
const { PipelineEngine } = require("./src/modules/automation/engine");
const automationModule = require("./src/modules/automation/api/routes");
const { setEngine } = automationModule;
const automationRouter = automationModule.router;

// OCR controller
const controller = makeOcrController(pipeline, buildEngineFactory());

// Automation platform setup
const automationEngine = new PipelineEngine({
  lifecycleService: container.lifecycleService,
  reviewWorkstation: container.reviewWorkstation,
  defaultEngine: "tesseract.js",
});
setEngine(automationEngine);
automationModule.seedDefaultPipelines();

app.get("/api/v1", controller.serviceInfo);
app.post("/api/v1/ocr", uploadLimiter, upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const fmtErr = validateImageFormat(req.file);
      if (fmtErr) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: fmtErr });
      }
      const lang = (req.body && req.body.lang) || "eng";
      const langErr = validateLanguage(lang);
      if (langErr) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: langErr });
      }
      const contentErr = await validateImageContent(req.file.path);
      if (contentErr) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: contentErr });
      }
      const jobToken = ocrMetrics.begin();
      try {
        const result = await pipeline.run(
          { filePath: req.file.path, mimeType: req.file.mimetype, extension: path.extname(req.file.originalname).toLowerCase() },
          buildEngineFactory().resolve(req, {}),
          { lang }
        );
        ocrMetrics.success(jobToken, result && Number.isFinite(result.confidence) ? result.confidence : null);
        res.json(result);
      } catch (err) {
        ocrMetrics.failure(jobToken, err);
        throw err;
      }
    } catch (err) {
      console.error("Modular OCR error:", err.message);
      res.status(500).json({ error: "OCR processing failed" });
    } finally {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    }
  });

  app.get("/api/v1/health", (req, res) => {
    res.json({ status: "ok", service: "multilingual-ocr-service", mode: "modular", timestamp: new Date().toISOString() });
  });

  // Mount automation platform routes (pipelines, executions, webhooks, openapi)
  app.use("/api/v1", automationRouter);

  // Mount Document Repository routes under /api/v1
  const documentRepoModule = require("./src/modules/document-repository/http-adapter");
  app.use("/api/v1", documentRepoModule.router);

  // Mount Review Workstation routes under /api/v1
  const reviewModule = require("./src/modules/review-workstation/http-adapter");
  app.use("/api/v1", reviewModule.router);

  return { app, container, pipeline };
}

let started = null;
let httpServer = null;

function gracefulShutdown(signal) {
  serverShuttingDown = true;
  console.log(`Received ${signal}, draining...`);
  if (httpServer) {
    httpServer.close(() => process.exit(0));
    setTimeout(() => {
      console.error("Forced shutdown due to timeout");
      process.exit(1);
    }, 10000).unref();
  } else {
    process.exit(0);
  }
}

if (require.main === module) {
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  if (process.env.NODE_ENV === "production") {
    const problems = validateProductionSecrets();
    if (problems.length) {
      console.error(`Refusing to start in production: ${problems.join("; ")}`);
      process.exit(1);
    }
  }
}

bootstrap().then((result) => {
  started = result;
  if (require.main === module) {
    httpServer = result.app.listen(PORT, () => {
      console.log(`Modular OCR service running on http://localhost:${PORT}`);
    });
  }
}).catch((err) => {
  console.error("Modular bootstrap failed:", err.message);
  process.exit(1);
});

module.exports = { app, bootstrap, started, userStore, ocrMetrics, requestUsage, validateProductionSecrets };
