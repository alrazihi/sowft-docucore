# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Bulk 6 — full-text search**
  (`src/modules/document-repository/full-text-search.js`): search
  over registered documents' titles, extracted text and persisted
  form fields (`metadata.extractedFields`) with Bulk 2 folding
  (case-, accent- and Arabic-diacritic-insensitive), AND term
  semantics, hit-count + title-bonus + phrase-bonus scoring, and
  word-window snippets carrying exact match offsets
  (`snippet.matches[]`). `GET /api/v1/search?q=…` supports `lang`,
  `dateFrom`/`dateTo` (ISO or DD/MM/YYYY), `template` (name or key),
  `docType`, `tenantId` and `limit`/`offset` pagination; deleted
  documents are excluded, unknown tenants return empty results.
  Saved searches (name + query + filters, in-memory store like zone
  sets) support create/list/delete at `/api/v1/search/saved` and
  execution via `POST /api/v1/search/saved/:id/run`. Tests:
  `tests/full-text-search.test.js`.
- **Bulk 5 — accounting export**
  (`src/modules/ocr-processing/accounting-export.js`): extracted
  form fields render through a column profile (field order, headers,
  CSV delimiter default `;`, per-column `text|number|iso-date`
  formatting) to CSV (UTF-8 BOM, CRLF, quoting), XML (sanitised,
  deduped tags, escaped content) or XLSX (OpenXML via the existing
  `jszip` dependency; `number` columns become real numeric cells).
  `POST /api/v1/accounting-export` accepts documents in `values`,
  `fields` array or field-map shape plus an explicit `profile`, or a
  `templateId` deriving the profile from a form template (labels as
  headers, date-validated fields as ISO dates); responses are file
  downloads (`Content-Disposition`, `X-Export-Rows`). Form-extract
  registrations now persist `metadata.extractedFields`, enabling
  `GET /api/v1/accounting-export?templateId=…&format=csv|xml|xlsx`
  to export a template's processed documents (404 when the template
  is unknown or has no extracted documents). Generation is
  stateless — schedule it by calling the endpoint externally.
  Tests: `tests/accounting-export.test.js`.
- **Bulk 4 — hot-folder ingestion**
  (`src/modules/ingestion/hot-folder.js`, wired in `app.js`):
  setting `HOT_FOLDER_DIR` starts a polling watcher on the default
  entry point. Each dropped document (png/jpg/tiff/bmp/pdf) is
  processed only once stable — size and mtime unchanged across
  consecutive polls for `HOT_FOLDER_STABLE_MS` (default 3000) — so
  partially-copied scans are never OCR'd; temp/partial files
  (`.tmp`, `.crdownload`, `~`, dotfiles) are ignored. Files run
  through the full OCR pipeline (`ocrHotFolderFile`: format/size/
  content checks, embedded-or-raster PDFs, Bulk 2 duplicate
  fingerprinting, Bulk 3 validation + routing, document
  registration with `metadata.source = "hot-folder"`, optional
  review-task creation), then move to `done/` on success or
  `error/` on failure (name collisions suffixed `-1`, `-2`, …,
  never overwritten). A capped in-memory run log (file, status,
  confidence, route, validation outcome, duration, error) backs
  `GET /api/v1/hot-folder/status` and a manual
  `POST /api/v1/hot-folder/scan`; both report `enabled: false` /
  404 when unconfigured. Tunables: `HOT_FOLDER_POLL_MS` (2000),
  `HOT_FOLDER_STABLE_MS` (3000), `HOT_FOLDER_LANG` (eng). Distinct
  from the ingestion pipeline's chokidar `FolderWatcher` adapter,
  which performs no OCR; both stay live. Tests:
  `tests/hot-folder.test.js`.
- **Bulk 3 — cross-field validation + confidence routing**
  (`src/modules/ocr-processing/field-validation.js`): every OCR
  response (`/ocr` image/PDF/zones, `/ocr/batch`, `/ocr/form-extract`)
  now carries `validation` — explainable checks (invoice arithmetic
  total ≈ net + tax within `max(0.02, 0.1% of total)` tolerance, IBAN
  mod-97, Algerian RIB key with warn-on-mismatch, due-after-issue
  date order), each `pass|fail|warn|skip` with its inputs — and
  `routing` (`auto-accept` vs `review`) decided from document
  confidence (`OCR_REVIEW_MIN_CONFIDENCE`, default 70), per-field
  confidences (`OCR_REVIEW_MIN_FIELD_CONFIDENCE`, default 75, with
  per-template-field `confidenceThreshold` overrides now preserved by
  the form-template schema) and validation failures. Structured
  template fields win; gaps are filled by labelled EN/FR/AR invoice
  extraction over the raw text (rate-aware, e.g. `TVA 19% : 190,00`).
  Embedded-text PDFs (confidence 0 by convention) skip the
  document-confidence check. Outcomes are stored in registration
  metadata (`validationValid`, `route`, `routingReasons`), and with
  `AUTO_CREATE_REVIEW_TASKS=true` routed documents get a review task
  (`routing.reviewTaskId`). Tests: `tests/cross-field-validation.test.js`.
- **Bulk 2 — duplicate detection** (`src/modules/document-repository/duplicates.js`):
  every document now carries a fingerprint (`metadata.fingerprint`):
  SHA-256 of the stored original bytes, SHA-256 of normalised
  extracted text (case/whitespace/accent-insensitive), and business
  keys (invoice references, normalised amounts, dates) extracted
  from the text. Registration — `POST /api/v1/documents` as well as
  every OCR path (`/ocr` image/PDF/zones, `/ocr/batch`,
  `/ocr/form-extract`) — scores the new document against the
  tenant's existing documents and warns with explainable matches
  (`identical-file` 100, `identical-text` 95, same invoice ref +
  amount 85, same ref 70, same amount + date 55) in a `duplicates`
  response field; `GET /api/v1/documents/:id/duplicates` lists a
  document's matches on demand. Documents registered before this
  feature are fingerprinted on the fly from stored content/text;
  deleted documents are excluded. Tests:
  `tests/duplicate-detection.test.js`.
- **Bulk 1 — scanned multi-page PDF OCR** (`src/modules/ocr-processing/pdf-raster.js`):
  image-only PDFs (the standard scanned-invoice case) previously
  returned empty text because extraction is embedded-text-only. They
  are now rasterised page by page with MuPDF (new `mupdf` dependency,
  lazy ESM import with graceful degradation) and OCR'd through the
  normal preprocess pipeline on both `POST /ocr` and `POST /ocr/batch`.
  Responses gain `ocrMode` (`embedded` fast path unchanged for text
  PDFs, `raster` for scanned), the real page count (previously always
  1), per-page `pageResults` (confidence + text length), mean
  confidence over raster pages, and `truncated: true` when the
  `PDF_OCR_MAX_PAGES` cap (default 10, `PDF_RASTER_SCALE` default 2)
  cuts the document short; TSV output now carries the real page
  number. Roadmap: `docs/development/real-world-roadmap.md`. Tests:
  `tests/pdf-raster-ocr.test.js`.
- **Enterprise operations batch (20 features)** — observability,
  integrity and deployment hardening across the default entry point:
  Prometheus text exposition at `GET /api/v1/metrics/prometheus`
  (`sowft_ocr_*` counters/gauges from `metrics.js`); per-route HTTP
  usage counters at `GET /api/v1/usage` (generated ids collapse to
  `:id`, top routes + error rate); `GET /health/live`,
  `GET /health/ready` (503 `draining` during shutdown) and
  `GET /version` (package version, git SHA, Node version, uptime)
  probes; `X-Request-Id` tracing (well-formed inbound ids echoed,
  otherwise minted); production secret validation that refuses to
  start with missing/placeholder `API_KEYS`/`OAUTH_SECRET` or a set
  `UI_DEV_API_KEY` (`validateProductionSecrets` in `app.js`, wired at
  listen time only); session inventory (`GET /auth/sessions` lists
  8-char token prefixes only, `DELETE /auth/sessions/:prefix`
  revokes) and `passwordPolicy` in `GET /auth/config`; `POST /ocr`
  output formats `txt`/`tsv` (Tesseract-style TSV with word boxes)
  plus `Idempotency-Key` replay (10-min TTL, SHA-256 file hash in the
  cache key, `Idempotency-Replayed: true` on hits);
  `POST /text/detect-language` (Arabic/French/English/mixed from
  script shares and stopwords, with direction); document
  `POST /api/v1/documents/bulk-delete` (≤100 ids, legal-held docs
  skipped) and `GET /api/v1/documents/:id/checksum` (SHA-256 of the
  stored original); form-template and zone-set export/import
  (`GET …/export`, `POST …/import`, ≤100 items, duplicates skipped,
  client-supplied `predefined` never honoured). UI: command palette
  (Ctrl/Cmd+K), keyboard shortcuts (`/` search, `?` help, `t`
  theme), first-visit OS colour-scheme theme with a persisted manual
  choice, and a PWA shell (web app manifest, SVG icon, network-first
  service worker caching only static UI assets). Tests:
  `tests/enterprise-features.test.js` (29 tests).
- **Modular entry-point parity (`app.modular.js`)** — the alternate
  entry point previously served no UI and none of the local-account
  auth surface, so login and README-documented flows could not run
  against it. It now serves the bundled UI (`public/ui` static +
  SPA fallback + `/js/dev-seed.js`), the full `/auth/*` surface
  (config with password policy, login/register/me/logout, session
  inventory) with the same per-user `sk_` key → RBAC env-key
  translation and loopback dev-key shim (both registered before the
  `/api/v1` routers mount), the ops probes (`/health/live`,
  `/health/ready`, `/version`), `/api/v1/metrics`,
  `/api/v1/metrics/prometheus`, `/api/v1/usage` and
  `/api/v1/engines/health`, request-id tracing, and PUT/DELETE CORS
  methods; its `/api/v1/ocr` handler now records OCR metrics
  (validation failures excluded), shutdown flips the readiness
  draining flag, and production startup refuses missing/placeholder
  secrets identically to `app.js`. Remaining intentional differences:
  modular-pipeline processing (no resident Tesseract workers to
  report), in-memory persistence, and legacy `/ocr` + `/text/*`
  routes staying on `app.js`. Tests: `tests/modular-parity.test.js`.
- **OCR zones, pre-processing and post-processing** (`src/modules/ocr-processing/`):
  per-request `preprocess` options (deskew, rotate, Otsu/manual
  threshold, invert, median denoise, trim, resize/upscale) and
  `postprocess` options (word-confidence filter, regex replacements,
  whitespace collapse, entity extraction) on `POST /ocr` and
  `/ocr/batch`; automatic text-zone detection via ink projections
  (`POST /ocr/zones/detect`, `zones=auto`) plus manual zones (inline
  rectangles, per-zone language) with per-zone OCR results; named zone
  sets CRUD at `/api/v1/ocr/zone-sets`, applied via the `zoneSet`
  field. UI: OCR Studio zone overlay/editor and pre/post panels, new
  **Zone Templates** screen. Tests: `tests/ocr-zones-prepost.test.js`.
- **Image/OCR enhancement tools** — pre-processing gains contrast
  (0.25–4), brightness (0.25–2.5), gamma (0.1–3), Gaussian blur
  (sigma 0–10), white-margin padding (0–500px), and local-mean
  *adaptive* thresholding (`threshold: "adaptive"`, integral-image
  binarization with `adaptiveWindow`/`adaptiveC`) for uneven lighting;
  post-processing gains `joinHyphenated` (rejoins words split by a
  hyphen at a line break); `POST /ocr` and `/ocr/batch` accept a `psm`
  field (Tesseract page-segmentation mode 0–13, applied per request on
  the shared workers, echoed in the response). The modular
  preprocessor passes the new options through from profiles. UI: OCR
  Studio gains contrast/gamma/blur/padding selects, an
  auto/adaptive threshold select, a PSM select, and a
  join-hyphenated toggle. Defaults are unchanged (historical pipeline
  steps asserted in tests). Tests: `tests/ocr-enhance.test.js`,
  `tests/ui-zones.test.js`.
- **Modern UI + login/register with seeded accounts** — the bundled UI
  gets a refreshed theme (gradient sidebar/accents, glass header, pill
  navigation, layered shadows, enter animations; same class contract)
  and inline SVG icons throughout (sprite in `index.html`, icon per NAV
  item, header brand/theme/help/user-chip icons; no external requests,
  CSP-safe). New **Sign in / Register** screen (`#/login`, route-guarded)
  backed by local user accounts (`/auth/login`, `/auth/register`,
  `/auth/me`, `/auth/logout`, `/auth/config`): scrypt-hashed passwords,
  JSON persistence (`data/users.json`), 24h sessions, and demo seed
  accounts (`admin`, `reviewer`, `viewer`) with one-click autofill
  chips (disable with `SEED_USERS=false`). Self-registration creates
  `reader` accounts; per-user API keys are translated to same-role
  RBAC env keys in `app.js`, keeping existing authorization
  authoritative. Tests: `tests/auth-users.test.js`, `tests/ui-auth.test.js`.
- **PaddleOCR-assisted form templates** — PaddleOCR (out-of-process
  Python helper, `scripts/paddleocr_detect.py`, interpreter via
  `PADDLE_PYTHON`) detects text boxes on a sample document and
  proposes named extraction fields (label/value pairs →
  relative boxes + sample values). `POST /api/v1/form-templates/detect`
  returns the proposal (HTTP 503 with install hint when PaddleOCR is
  absent); templates are CRUD at `/api/v1/form-templates` and applied
  by `POST /ocr/form-extract` (word-to-field assignment by box
  containment). `GET /api/v1/paddle/status` reports availability.
  UI: Form Templates (PaddleOCR) panel in Zone Templates.
  Tests: `tests/paddle-form.test.js`.
- **Predefined Algerian document templates** — 21 seeded templates
  (`config/algerian-templates.json`, module
  `src/modules/ocr-processing/algerian-templates.js`): identity/civil
  status (CNIBE, biometric passport, driving licence, birth
  certificate EC7/S12, family record book, residence), corporate/tax
  (trade register RC, NIF card, NIS, tax clearance/extrait de rôle,
  G50, articles of association), social security (Chifa card, CNAS,
  CASNOS, CACOBATPH, payslip) and banking/vehicles (RIB/RIP statement,
  commercial invoice, carte grise, technical inspection). Each carries
  trilingual names/descriptions/labels (`ara`/`fra`/`eng`), anchor
  regexes matched against Arabic-only/French-only/bilingual/English
  OCR headers via `POST /api/v1/form-templates/match` (also returned as
  `suggestions`/`matchedTemplate` by the PaddleOCR detect endpoint),
  per-field language hints, format validations (NIN/NIF/NIS/RC/RIB
  20-digit/dates DD/MM/YYYY or YYYY-MM-DD/VIN/plates) applied in
  `POST /ocr/form-extract` as per-field `valid`, and Arabic/French
  pipeline normalisation of text fields. Seeded at startup as
  read-only `predefined: true` form templates **and** zone sets
  (`SEED_PREDEFINED_TEMPLATES=false` disables; update/delete → HTTP
  403), badged in the Zone Templates UI with a match tester.
  `POST /ocr/form-extract` also accepts `autoMatch=true` to pick the
  matched predefined template from the OCR text. CLI check:
  `node scripts/seed-algerian-templates.js`. Tests:
  `tests/algerian-templates.test.js`.
- **Phone camera scanning** — **Scan with camera** buttons in the
  Document Inbox and OCR Studio (`public/ui/js/mobile-scan.js`): live
  rear-camera capture via `getUserMedia` (secure contexts only) with
  switch-camera/torch, capture → retake/use review, frame encoded to
  PNG (max 1920px wide, which also sidesteps phone HEIC photos) and
  fed into the existing upload/OCR flow as a normal file. Image-only
  template inputs carry `capture="environment"` so mobile file
  pickers offer the camera natively; without live capture support the
  UI explains the HTTPS/localhost requirement and falls back to the
  file picker. Verified end-to-end with a fake camera device at a
  390px phone viewport (capture → OCR done in Inbox, preview loaded
  in OCR Studio). Tests: `tests/ui-mobile-scan.test.js`.

### Fixed

- **Header crowding / API Key letter-stacking** — in narrow panes the
  header "API Key" button wrapped one letter per line and the user chip
  overflowed the top bar by ~50px (the workspace `<select>` inherited
  `width: 100%` from the shared input rule, expanding past its flex
  base size). Header text controls are now pinned single-line
  (`#apiKeyBtn` nowrap/flex-shrink 0, `#workspaceSelect` width auto),
  the search field absorbs shrinking (`min-width: 0`), the
  header-right group sizes to content, workspace select hides at
  ≤560px, and `.btn.icon` buttons get a real 34px box instead of the
  18px SVG `.icon` size. Long endpoint lists and commands wrap inside
  cards (`code`/card text `overflow-wrap: anywhere`, `pre` scrolls).
  Verified with headless-Edge CDP probes at 1400/1024/768/560/420/360px:
  no document overflow, button stays one line, endpoints wrap.
  Tests: `tests/ui-responsive.test.js`.
- **`/version` swallowed by the SPA fallback** — the deep-link
  fallback regex excluded `/health` but not `/version`, so the new
  build-info probe returned `index.html`. `/version` is now excluded
  like the other machine-readable probes.
- **Document creation dropped the `content` field** — `POST
  /api/v1/documents` destructured the payload without `content`, so
  stored originals were always `null` and the content/checksum
  endpoints could never serve them. The field is now passed through
  to `registerDocument` (still excluded from list/detail payloads by
  `formatDocument`).
- **Sidebar collapsed by default** — the shell now starts in the
  64px icon rail (nav labels hidden, hover tooltips via `title`) for
  more workspace; the header chevron toggle expands it to 252px and
  the choice persists per browser (`sowftSidebarCollapsed`). On
  narrow screens (≤900px) the same button toggles the off-canvas nav,
  which now also closes after picking a destination.
- **Overview dashboard wiring (v1 alignment, metrics, engine health,
  activity)** — `GET /api` now reports `version: "v1"` and
  `mode: "default"` (was missing/`legacy`, shown as "v0 / ok
  (legacy)"); `GET /api/v1/health` matches. New
  `GET /api/v1/metrics` feeds the dashboard's processing metrics
  (completed/failed/in-flight jobs, average processing time, mean
  OCR confidence, throughput — `src/modules/ocr-processing/metrics.js`,
  fed by `/ocr`, `/ocr/batch`, `/ocr/form-extract`), and new
  `GET /api/v1/engines/health` reports live Tesseract worker states
  (per-language idle/busy) and PaddleOCR availability — replacing
  the hardcoded "unavailable (no backend data source)" panels.
  Successful OCR submissions now register a document in the
  repository (`indexed`, tenant `default`), so
  `/api/v1/documents/stats` and Recent Activity reflect real usage
  instead of permanent zeros. Tests: `tests/metrics-overview.test.js`.
- **Responsive clipping on OCR Studio** — measured via headless Edge
  (CDP) at 1600/1280/1024/768/560/420px: long buttons ("Run OCR
  (zones & processing)") and button rows clipped inside their panels
  and the viewer toolbar overflowed at 420px. Buttons now wrap text,
  flex gap rows and card headers wrap, grid items can shrink
  (`min-width: 0`), long words break in cards/tables, and the layout
  goes single-column at ≤560px (OCR Studio side panels included).
  Regression tests: `tests/ui-responsive.test.js`.
- **OCR execution in the default entry point (`app.js`)** — two
  pre-existing defects fixed with regression tests
  (`tests/ocr-pipeline.test.js`, real HTTP requests):
  image OCR returned HTTP 500 for every language because no
  Tesseract worker was ever registered/created (and the pre-v5
  `addJob(lang, fn)` scheduler signature was used); workers are now
  created lazily per language, cached, serialized per worker, and
  timed out via `OCR_TIMEOUT_MS`. PDF text extraction returned
  empty text because `.text` was read synchronously from the
  Promise returned by `pdf-parse`; `extractPdfText` is now async
  and awaited by both `/ocr` handlers.
- **PDF parsing robustness** — `extractPdfText` hands pdf-parse a
  byteOffset-0 `Uint8Array` copy (the bundled pdf.js misreads pooled
  Buffers from `fs.readFileSync`, throwing `bad XRef entry` — the cause
  of intermittent Linux CI failures) and, on parse failure, rebuilds
  the xref table from scanned object offsets and retries once. The
  same copy fix is applied at every pdf-parse call site.
- **Browser CORS rejection of the bundled UI** — the origin callback
  only allowed the exact `CORS_ORIGINS` list (`localhost:3000`/
  `localhost:5000`), so opening the UI via `127.0.0.1:5000` or any
  non-default port (e.g. `localhost:5001` for `app.modular.js`) made
  every browser POST fail with HTTP 500 `Not allowed by CORS` — Inbox
  OCR never completed and the OCR Studio preview stayed empty.
  Loopback origins (`localhost`, `127.0.0.1`, `::1`) on any port are
  now always allowed in both entry points; non-loopback origins still
  require explicit listing in `CORS_ORIGINS`. Tests in
  `tests/security-compat.test.js`; verified with headless Edge (CDP)
  image + PDF preview flows.
- **BMP uploads rejected despite being an advertised format** — `.bmp`
  was in the extension/MIME allowlists, but sharp cannot decode BMP,
  so every BMP upload failed content validation with HTTP 400 (and
  browsers sending `image/x-ms-bmp` were rejected by the MIME check).
  BMP inputs are now transcoded to PNG before the sharp pipeline
  (`src/modules/ocr-processing/bmp.js`, wired into content validation
  in both entry points and `preprocessImageBuffer`); `image/x-bmp` /
  `image/x-ms-bmp` MIME aliases accepted. Found by the samples
  accuracy sweep (`samples/ACCURACY-REPORT.md`): after the fix,
  PNG/JPG/TIFF/BMP all OCR exact (CER 0%) at the expected language.

### Changed (repository organisation, branch `chore/repository-organisation`)

- Documentation reorganised under `docs/` (`architecture/`, `api/`,
  `development/`, `deployment/`, `security/`, `testing/`, `decisions/`,
  `historical/`, `phase4c/review-package/`); historical phase/security/UI
  reports and the pre-remediation `REVIEW.md` moved to `docs/historical/`
  with `git mv` (history preserved). Brand assets moved
  `assets/` -> `public/assets/`. Dead `public/style.css` removed.
- No runtime, API contract, schema, or environment-variable changes.
  Tooling fixes only: `npm run evaluate` script added (golden-corpus
  harness), `evaluate.yml` artifact step removed (harness writes no file),
  `Dockerfile.prod` no longer copies the git-ignored `eng.traineddata`,
  `docker-compose.prod.yml` build paths corrected and the Prometheus
  service (missing config file) removed; `API_KEYS` is now a required
  compose variable with no default secret.
- Package metadata completed for the first tagged release
  (`v1.1.0-rc.1`): expanded `keywords`, added `repository`, `homepage`
  and `bugs` URLs, `engines.node >=24`, and structured `author`.
  Version remains `1.1.0-rc.1` (release candidate) — not a stable
  release; see the known OCR limitations in `README.md`.


### Changed

- **Rebranding (preparation):** product renamed from
  multilingual-ocr-service to **Sowft DocuCore** (Sowft) —
  "Intelligent Document Processing, From Scanned Pages to Structured
  Information." New logo/social-preview assets, package metadata,
  README and presentation updates on branch `brand/sowft-docucore`.
  No runtime/API/schema/environment changes; the GitHub repository
  rename to `alrazihi/sowft-docucore` is prepared but pending
  credentialed execution (see SOWFT_REBRANDING_REPORT).

## [1.1.0-rc.1] - 2026-12-12

Release candidate for **Phase 4C.1 — PostgreSQL foundation**.
This is **not** a production cutover: SQLite remains the production
persistence backend, and PostgreSQL is opt-in (`POSTGRES_ENABLED=true`
plus a valid `DATABASE_URL`; `DATABASE_URL` alone never selects it).
No production database was migrated by this release.

### Added

- **PostgreSQL persistence foundation** (`src/modules/persistence/postgres/`):
  explicit fail-closed backend selection, classified error taxonomy,
  pooled connections with commit-phase-aware transaction helpers.
- **Versioned migrations** (`backend/migrations/postgres/0001–0005`):
  transactional, checksummed, drift-refusing runner with a
  `schema_migrations` ledger; gated destructive down-migrations.
- **Tenant isolation at the database**: composite `(tenant_id, id)` keys,
  tenant-bound composite FKs with `RESTRICT` on history/audit parents,
  FORCE row-level security for the non-owner serving role `ocr_app`,
  transaction-local tenant context plus explicit tenant predicates,
  SECURITY DEFINER `list_tenant_ids()` startup enumeration.
- **Durable HTTP mutation boundary**: success bytes are released only
  after COMMIT for `send`/`json`/`end`/`write`/`writeHead`; snapshot
  restore + index rebuild on failure/conflict; ambiguous-COMMIT
  reconciliation via persisted operation records (never blind retry).
- **Idempotency**: optional `Idempotency-Key` with SHA-256 request
  fingerprint and hashed actor identity; replay and 409 conflict rules.
- **Concurrency controls**: in-process mutation mutex (single serving
  process), optimistic `row_version` checks with `SELECT … FOR UPDATE`.
- **Immutability guarantees**: document-version and correction-content
  triggers, append-only audit log with sequence allocation.
- **SQLite → PostgreSQL migration rehearsal**
  (`scripts/postgres-migrate-sqlite.js`): trio copy, `schema_version`
  validation, count/hash verification, JSON report + SHA-256 sidecar,
  disposable target databases only.
- **Recovery verification**: restart hydration, `pg_dump`/`pg_restore`
  drill, backend-termination rollback, statement-timeout handling,
  client-disconnect and subprocess-kill-after-commit tests.
- **Benchmark tooling** (`scripts/postgres-bench.js`) and CI PostgreSQL 16
  service running the full suite (326 tests: 240 baseline + 86 new).
- **Migrate CLI** (`scripts/postgres-migrate.js`) and role bootstrap
  (`scripts/postgres-bootstrap-roles.sql`).

### Changed

- **Licensing**: first-party code is now licensed under the
  **PolyForm Noncommercial License 1.0.0** (commercial use prohibited),
  replacing MIT for copies obtained from this change onward. Copies
  obtained under the previous MIT License retain their MIT rights.
  See `docs/legal/LICENSING.md`. Third-party components are unaffected
  and inventoried in `docs/legal/THIRD_PARTY_LICENSES.md`.
- CI: Node.js 24, reproducible `npm ci`, PostgreSQL 16 service.
- Codebase now requires Node.js 24 (uses `node:sqlite`); Docker base
  images updated accordingly.

### Known limitations

- Single serving process assumption for PostgreSQL mode (L1).
- Domain entities without `tenantId` (tasks, policies, holds, some audit
  entries) are attributed via linked documents; unattributable entities
  fail closed (L2).
- O(state) snapshot/diff per PostgreSQL mutation (L4).
- Automation registries and legacy `/ocr` routes remain outside the
  durability boundary, as before (L5).
- PITR is a documented procedure only; logical dump/restore is the
  rehearsed recovery path (L7).
- Full list: `docs/phase4c/PHASE4C_1_KNOWN_LIMITATIONS.md`.

### Migration notes

- No production migration is performed by this release. To evaluate
  PostgreSQL mode locally, follow
  `docs/phase4c/PHASE4C_1_OPERATIONS.md` (bootstrap roles → create
  database → `node scripts/postgres-migrate.js` → enable explicitly).
- The SQLite rehearsal migrates into a generated disposable database
  and drops it by default; use `--keep-db` only for inspection.
