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
    /** Prometheus text exposition (0.0.4) for scraping /api/v1/metrics/prometheus. */
    toPrometheus() {
      const s = this.snapshot();
      const lines = [
        "# HELP sowft_ocr_jobs_started_total OCR jobs started since process start",
        "# TYPE sowft_ocr_jobs_started_total counter",
        `sowft_ocr_jobs_started_total ${s.started}`,
        "# HELP sowft_ocr_jobs_completed_total OCR jobs completed since process start",
        "# TYPE sowft_ocr_jobs_completed_total counter",
        `sowft_ocr_jobs_completed_total ${s.completed}`,
        "# HELP sowft_ocr_jobs_failed_total OCR jobs failed since process start",
        "# TYPE sowft_ocr_jobs_failed_total counter",
        `sowft_ocr_jobs_failed_total ${s.failed}`,
        "# HELP sowft_ocr_jobs_in_flight OCR jobs currently processing",
        "# TYPE sowft_ocr_jobs_in_flight gauge",
        `sowft_ocr_jobs_in_flight ${s.inFlight}`,
        "# HELP sowft_ocr_avg_duration_ms Average OCR job duration in milliseconds",
        "# TYPE sowft_ocr_avg_duration_ms gauge",
      ];
      if (s.avgDurationMs != null) lines.push(`sowft_ocr_avg_duration_ms ${s.avgDurationMs}`);
      lines.push(
        "# HELP sowft_ocr_mean_confidence Mean Tesseract word confidence (0-100) over completed raster jobs",
        "# TYPE sowft_ocr_mean_confidence gauge"
      );
      if (s.meanConfidence != null) lines.push(`sowft_ocr_mean_confidence ${s.meanConfidence}`);
      lines.push(
        "# HELP sowft_ocr_throughput_per_minute Completed OCR jobs per minute since process start",
        "# TYPE sowft_ocr_throughput_per_minute gauge",
        `sowft_ocr_throughput_per_minute ${s.throughputPerMinute}`,
        "# HELP sowft_process_uptime_seconds Process uptime in seconds",
        "# TYPE sowft_process_uptime_seconds gauge",
        `sowft_process_uptime_seconds ${s.uptimeSeconds}`,
        ""
      );
      return lines.join("\n");
    },
  };
}

module.exports = { createOcrMetrics, createRequestUsage, normalizeRoutePath };

/**
 * Per-route HTTP usage counters (in-memory, process lifetime).
 * Route segments that look like generated ids (ft_12, zs_3, UUIDs,
 * long hex, pure numbers) collapse to `:id` so counters stay bounded
 * and comparable. Surfaced at GET /api/v1/usage.
 */
function normalizeRoutePath(p) {
  const pathOnly = String(p || "/").split("?")[0];
  return pathOnly.split("/").map((seg) => {
    if (/^(ft|zs)_\d+$/.test(seg)) return ":id";
    if (/^\d+$/.test(seg)) return ":id";
    if (/^[0-9a-f]{16,}$/i.test(seg)) return ":id";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
    return seg;
  }).join("/") || "/";
}

function createRequestUsage() {
  const startedAt = new Date().toISOString();
  const routes = new Map();
  let total = 0;
  return {
    observe(method, pathName, status) {
      total += 1;
      const route = normalizeRoutePath(pathName);
      const key = `${method} ${route}`;
      let entry = routes.get(key);
      if (!entry) {
        if (routes.size >= 500) return;
        entry = { method, route, count: 0, errors: 0 };
        routes.set(key, entry);
      }
      entry.count += 1;
      if (status >= 400) entry.errors += 1;
    },
    snapshot(limit = 20) {
      const list = [...routes.values()]
        .map((r) => ({ ...r, errorRate: r.count ? Math.round((r.errors / r.count) * 10000) / 10000 : 0 }))
        .sort((a, b) => b.count - a.count)
        .slice(0, limit);
      const errors = [...routes.values()].reduce((sum, r) => sum + r.errors, 0);
      return {
        since: startedAt,
        total,
        errors,
        errorRate: total ? Math.round((errors / total) * 10000) / 10000 : 0,
        routes: list,
      };
    },
    reset() {
      routes.clear();
      total = 0;
    },
  };
}
