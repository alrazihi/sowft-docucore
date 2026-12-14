/**
 * In-memory OCR processing metrics for the default entry point.
 *
 * Fed by the /ocr, /ocr/batch and /ocr/form-extract handlers in
 * app.js; surfaced at GET /api/v1/metrics for the Overview
 * dashboard. Counts only jobs that reached processing (validation
 * rejections are not measured). Mean confidence is the average
 * Tesseract word confidence over completed raster OCR jobs —
 * embedded-text PDF jobs report no confidence and are excluded
 * from that average (their duration/completion still count).
 */
function createOcrMetrics() {
  const startedAt = Date.now();
  let started = 0;
  let completed = 0;
  let failed = 0;
  let inFlight = 0;
  let totalDurationMs = 0;
  let confidenceSum = 0;
  let confidenceSamples = 0;
  let lastFinishedAt = null;
  let lastError = null;

  return {
    begin() {
      started += 1;
      inFlight += 1;
      return { t0: Date.now() };
    },
    success(token, confidence) {
      const durationMs = token ? Date.now() - token.t0 : 0;
      completed += 1;
      inFlight = Math.max(0, inFlight - 1);
      totalDurationMs += durationMs;
      if (Number.isFinite(confidence)) {
        confidenceSum += confidence;
        confidenceSamples += 1;
      }
      lastFinishedAt = new Date().toISOString();
    },
    failure(token, err) {
      failed += 1;
      inFlight = Math.max(0, inFlight - 1);
      lastError = err && err.message ? String(err.message).slice(0, 200) : String(err || "unknown error");
      lastFinishedAt = new Date().toISOString();
    },
    snapshot() {
      const uptimeSeconds = Math.round((Date.now() - startedAt) / 1000);
      return {
        started,
        completed,
        failed,
        inFlight,
        avgDurationMs: completed ? Math.round((totalDurationMs / completed) * 10) / 10 : null,
        meanConfidence: confidenceSamples ? Math.round((confidenceSum / confidenceSamples) * 10) / 10 : null,
        throughputPerMinute: uptimeSeconds > 0 ? Math.round((completed / (uptimeSeconds / 60)) * 100) / 100 : 0,
        uptimeSeconds,
        lastFinishedAt,
        lastError,
      };
    },
    reset() {
      started = 0;
      completed = 0;
      failed = 0;
      inFlight = 0;
      totalDurationMs = 0;
      confidenceSum = 0;
      confidenceSamples = 0;
      lastFinishedAt = null;
      lastError = null;
    },
  };
}

module.exports = { createOcrMetrics };
