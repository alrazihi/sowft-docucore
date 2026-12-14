/**
 * Operational OCR hot folder (real-world roadmap Bulk 4).
 *
 * Staff (or a scanner / mail gateway) drop files into one directory;
 * this service polls it, waits until each file is *stable* (size and
 * mtime unchanged across consecutive polls for at least `stableMs` —
 * partially-copied scans are never OCR'd), runs the injected OCR
 * processor, then moves the file to `done/` on success or `error/`
 * on failure and appends an entry to the in-memory run log
 * (`status()` / `getRunLog()`), surfaced at
 * `GET /api/v1/hot-folder/status`.
 *
 * This is deliberately distinct from
 * `source-adapters/folder-watcher.js` (`FolderWatcher`): that adapter
 * feeds the ingestion pipeline (format detection, fingerprinting,
 * quarantine) and performs no OCR. The hot folder here is the
 * drop-and-OCR operational path used by `app.js` when
 * `HOT_FOLDER_DIR` is set: OCR + cross-field validation + confidence
 * routing (Bulk 3) + duplicate detection (Bulk 2) + document
 * registration, with done/error file moves. Both stay live.
 *
 * @module modules/ingestion/hot-folder
 */
const fs = require("fs");
const path = require("path");

const SUPPORTED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".tiff", ".bmp", ".pdf"]);
const TEMP_SUFFIXES = [".tmp", ".part", ".crdownload", ".download", ".opdownload"];

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_STABLE_MS = 3000;
const DEFAULT_MIN_STABLE_CHECKS = 2;
const MAX_RUN_LOG_ENTRIES = 200;

/** True when a file name looks like a finished document, not a temp/partial copy. */
function isCandidateFileName(name) {
  if (!name || name.startsWith(".")) return false;
  if (name.startsWith("~$") || name.endsWith("~")) return false;
  const lower = name.toLowerCase();
  if (TEMP_SUFFIXES.some((s) => lower.endsWith(s))) return false;
  return SUPPORTED_EXTENSIONS.has(path.extname(lower));
}

/** Top-level candidate file names in `dir` (done/error subdirs excluded), sorted. */
function listCandidateFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && isCandidateFileName(e.name))
    .map((e) => e.name)
    .sort();
}

/**
 * Tracks per-file (size, mtime) signatures; a file is ready once its
 * signature is unchanged for at least `minChecks` observations
 * spanning at least `stableMs` milliseconds.
 */
class StabilityTracker {
  constructor({ stableMs = DEFAULT_STABLE_MS, minChecks = DEFAULT_MIN_STABLE_CHECKS } = {}) {
    this.stableMs = stableMs;
    this.minChecks = minChecks;
    this.tracked = new Map();
  }

  observe(filePath, stat, now = Date.now()) {
    const signature = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    const prev = this.tracked.get(filePath);
    if (!prev || prev.signature !== signature) {
      this.tracked.set(filePath, { signature, stableSince: now, checks: 1 });
      return false;
    }
    prev.checks += 1;
    return prev.checks >= this.minChecks && now - prev.stableSince >= this.stableMs;
  }

  forget(filePath) {
    this.tracked.delete(filePath);
  }
}

/** First free destination path for `fileName` inside `destDir` (name, name-1, name-2, …). */
function uniqueDestPath(destDir, fileName) {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  let candidate = path.join(destDir, fileName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${stem}-${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

/** Move a file, falling back to copy+unlink across devices (EXDEV). */
function moveFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Create the hot-folder service.
 * @param {Object} options
 * @param {string} options.directory watch directory (required)
 * @param {string} [options.doneDir] default `<directory>/done`
 * @param {string} [options.errorDir] default `<directory>/error`
 * @param {number} [options.pollIntervalMs=2000]
 * @param {number} [options.stableMs=3000]
 * @param {number} [options.minStableChecks=2]
 * @param {(filePath:string)=>Promise<Object>} options.ocrFile OCR processor;
 *   resolves { text, confidence, route, validationValid, duplicates } or throws
 * @param {(entry:Object)=>void} [options.onRun] called per completed file
 */
function createHotFolderService(options = {}) {
  const {
    directory,
    doneDir = directory ? path.join(directory, "done") : null,
    errorDir = directory ? path.join(directory, "error") : null,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    stableMs = DEFAULT_STABLE_MS,
    minStableChecks = DEFAULT_MIN_STABLE_CHECKS,
    ocrFile,
    onRun = null,
  } = options;
  if (!directory || typeof directory !== "string") throw new Error("hot folder directory is required");
  if (typeof ocrFile !== "function") throw new Error("hot folder ocrFile processor is required");

  const tracker = new StabilityTracker({ stableMs, minChecks: minStableChecks });
  const runLog = [];
  const totals = { processed: 0, failed: 0 };
  let timer = null;
  let running = false;
  let processing = false;

  function record(entry) {
    runLog.push(entry);
    if (runLog.length > MAX_RUN_LOG_ENTRIES) runLog.splice(0, runLog.length - MAX_RUN_LOG_ENTRIES);
    if (typeof onRun === "function") {
      try { onRun(entry); } catch { /* logging hook must never break processing */ }
    }
  }

  async function processFile(filePath, fileName) {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    try {
      const result = await ocrFile(filePath);
      const dest = uniqueDestPath(doneDir, fileName);
      moveFile(filePath, dest);
      totals.processed += 1;
      record({
        file: fileName,
        status: "done",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        confidence: result && result.confidence != null ? result.confidence : null,
        route: result && result.route ? result.route : null,
        validationValid: result && result.validationValid != null ? result.validationValid : null,
        textLength: result ? (typeof result.text === "string" ? result.text.length : (result.textLength ?? null)) : null,
        destName: path.basename(dest),
      });
      return { file: fileName, status: "done" };
    } catch (err) {
      let destName = null;
      let moveError = null;
      try {
        const dest = uniqueDestPath(errorDir, fileName);
        moveFile(filePath, dest);
        destName = path.basename(dest);
      } catch (moveErr) {
        moveError = moveErr.message;
      }
      totals.failed += 1;
      record({
        file: fileName,
        status: "error",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        error: err.message || String(err),
        destName,
        ...(moveError ? { moveError } : {}),
      });
      return { file: fileName, status: "error", error: err.message };
    }
  }

  /** One poll cycle; safe to call manually (re-entrant calls are skipped). */
  async function scanOnce() {
    if (processing) return { processed: 0, failed: 0, seen: 0, skipped: true };
    processing = true;
    const summary = { processed: 0, failed: 0, seen: 0, skipped: false };
    try {
      ensureDir(directory);
      const names = listCandidateFiles(directory);
      summary.seen = names.length;
      for (const name of names) {
        const filePath = path.join(directory, name);
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue; // vanished between listing and stat — not ours to chase
        }
        if (!stat.isFile()) continue;
        if (!tracker.observe(filePath, stat)) continue;
        tracker.forget(filePath);
        const outcome = await processFile(filePath, name);
        if (outcome.status === "done") summary.processed += 1;
        else summary.failed += 1;
      }
      return summary;
    } finally {
      processing = false;
    }
  }

  function start() {
    if (running) return status();
    ensureDir(directory);
    ensureDir(doneDir);
    ensureDir(errorDir);
    running = true;
    timer = setInterval(() => {
      scanOnce().catch((err) => console.warn("Hot folder scan failed:", err.message));
    }, pollIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
    scanOnce().catch((err) => console.warn("Hot folder scan failed:", err.message));
    return status();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    running = false;
    return status();
  }

  function getRunLog(limit = 50) {
    const n = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : 50;
    return runLog.slice(-n).map((e) => ({ ...e }));
  }

  function status() {
    return {
      running,
      directory,
      doneDir,
      errorDir,
      pollIntervalMs,
      stableMs,
      minStableChecks,
      processed: totals.processed,
      failed: totals.failed,
      runs: getRunLog(20),
    };
  }

  return { scanOnce, start, stop, status, getRunLog };
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  isCandidateFileName,
  listCandidateFiles,
  StabilityTracker,
  uniqueDestPath,
  moveFile,
  createHotFolderService,
  DEFAULTS: { pollIntervalMs: DEFAULT_POLL_INTERVAL_MS, stableMs: DEFAULT_STABLE_MS, minStableChecks: DEFAULT_MIN_STABLE_CHECKS },
};
