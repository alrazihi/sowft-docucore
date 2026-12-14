# OCR pipeline (default entry point)

How a document becomes extracted text in `app.js` today. Verified
against `app.js` during the repository organisation (Dec 2026).

```mermaid
flowchart TD
    A[POST /ocr or /ocr/batch<br/>multer upload] --> B{Extension + MIME<br/>allowlist}
    B -->|reject| E1[400 error]
    B --> C{File size<br/>MIN/MAX_FILE_SIZE}
    C -->|reject| E1
    C --> D{Sharp metadata<br/>valid image? PDFs skip}
    D -->|reject| E1
    D --> F{Language valid?<br/>eng ara fra + combos}
    F -->|reject| E1
    F --> G[preprocessImage<br/>Sharp: resize 2000, grayscale,<br/>normalize, sharpen]
    G --> H[runOcr via shared<br/>Tesseract.js scheduler<br/>timeout OCR_TIMEOUT_MS]
    H --> I[buildOcrResponse<br/>confidence, words, direction,<br/>Arabic pipeline options]
    I --> J[JSON response]
    A -. PDF .-> K[extractPdfText<br/>pdf-parse]
    K -.-> J
```

## Steps

1. **Upload.** `multer` disk storage into `uploads/`
   (`ocr-<timestamp><ext>`), `upload.single("file")` for `/ocr`,
   `upload.array("files", 10)` for `/ocr/batch`. Rate-limited by
   `uploadLimiter` (`RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`).
2. **Validation.** Extension allowlist
   (`.png .jpg .jpeg .tiff .bmp .pdf`), MIME allowlist
   (images + `application/pdf`), size bounds
   (`MIN_FILE_SIZE`/`MAX_FILE_SIZE`), Sharp metadata check for images,
   language allowlist (`eng`, `ara`, `fra`, `eng+ara`, `eng+fra`,
   `ara+fra`, `eng+ara+fra`).
3. **Preprocessing.** Sharp: resize to width 2000 (no enlargement),
   grayscale, normalize, sharpen → buffer. Per-request extensions
   (deskew, threshold, invert, denoise, trim, rotate, upscale) are
   available via the `preprocess` field — see below.
4. **OCR.** One Tesseract.js worker per requested language string is
   created lazily (`ensureWorker`), cached, and registered with a
   shared scheduler (`createScheduler`, retained for lifecycle/
   termination). Jobs are dispatched to the per-language worker
   directly — the installed tesseract.js v5 scheduler dequeues any
   idle worker regardless of language, so scheduler dispatch would
   silently OCR Arabic requests with an English worker — serialized
   per worker, with an `OCR_TIMEOUT_MS` race (default 120000 ms; a
   timeout rejects with a `timeout` error → HTTP 408). Worker creation
   uses `createWorker(lang)` (e.g. `"eng"`, `"ara"`, `"eng+ara"`);
   language data is fetched/cached by tesseract.js on first use.
   Regression tests: `tests/ocr-pipeline.test.js` (real image OCR for
   eng/ara/fra + PDF text, over real HTTP).
5. **Response shaping.** `buildOcrResponse` returns raw OCR `text`
   (no destructive character stripping — French accents are preserved),
   `language`, `confidence`, word count, a low-confidence warning below
   `CONFIDENCE_THRESHOLD`, Arabic detection/direction, and the Arabic
   pipeline result. Arabic transformations are **opt-in** (all default
   `false`): hamza/ta-marbuta/alif-maqsura normalisation, tatweel
   removal, diacritic removal, numeral conversion, OCR corrections.

## Text endpoints

`POST /text/arabic/normalize`, `/text/arabic/analyze`,
`/text/french/normalize`, `/text/french/analyze` accept `text/plain`
and run only the corresponding text pipeline
(`src/arabicPipeline.js` / `src/frenchPipeline.js`). They perform no
OCR. Rate-limited by `textLimiter` (3× the upload limit).

## PDF path

`extractPdfText(filePath)` in `app.js` is `async` and `await`s
`pdfParse(dataBuffer)` (`pdf-parse` v1 returns a Promise), returning
the extracted text; parse failures throw `PDF parsing is currently
unavailable` → HTTP 500 from the handler. Both `/ocr` and `/ocr/batch`
await it. (History: it previously read `.text` synchronously off the
Promise, always yielding `""`, and parse rejections were unhandled;
fixed with the worker-registration fix and covered by
`tests/ocr-pipeline.test.js`.) The modular ingestion handler
(`src/modules/ingestion/handlers/pdf-handler.js`) is a separate code
path exercised by `tests/enterprise.test.js`. Remaining debt:
`pdf-parse@1.1.1` itself is unmaintained — revisit the dependency
separately.

## Pre- and post-processing options

`POST /ocr` and `POST /ocr/batch` accept two JSON-object form fields
(`src/modules/ocr-processing/`):

- **`preprocess`** — `{ width, enlarge, grayscale, normalize, sharpen,
  denoise (3|5|7 median), invert, threshold ("auto"|"adaptive"|0-255),
  adaptiveWindow (odd, default 31), adaptiveC (default 15), contrast
  (0.25-4), brightness (0.25-2.5), gamma (0.1-3), blur (sigma 0-10),
  padding (white margin px, 0-500), deskew (bool), rotate (degrees),
  trim }`. Defaults reproduce the historical pipeline above. Deskew
  estimates the correction angle by maximizing row-projection variance;
  thresholding uses Otsu when `"auto"`, or local-mean adaptive
  binarization (integral image) when `"adaptive"` — the latter handles
  uneven lighting/shadows. Contrast/brightness/gamma/blur and white
  padding (Tesseract segments edge-touching text poorly) are applied in
  the Sharp chain. The response carries
  `preprocessing: { steps, skewAngle }` naming every applied step.
- **`postprocess`** — `{ minWordConfidence (0-100), replacements
  ([{pattern, replacement, flags}]), collapseWhitespace,
  joinHyphenated (rejoin words split by a hyphen at a line break),
  extractEntities }`. Applied to the OCR result before the Arabic
  pipeline; `extractEntities` adds emails/URLs/phones/dates/amounts/
  percentages/numbers extracted from the final text. Invalid JSON in
  either field → HTTP 400. PDF uploads honour `postprocess` only
  (pre-processing needs raster pixels).
- **`psm`** (form field, integer 0–13) — Tesseract page-segmentation
  mode (`tessedit_pageseg_mode`) applied to the shared per-language
  worker for that request only (`3` = fully automatic, the default when
  absent; e.g. `6` uniform block, `11` sparse text, `7` single line).
  Echoed as `psm` in the response when supplied; out-of-range → HTTP 400.
  Works on `/ocr`, `/ocr/batch`, and per-zone OCR.

## Zones

Zones are relative rectangles `{ name, page, x, y, width, height,
lang? }` (0..1 of image width/height, `lang` optionally overrides the
request language per zone). Supply them on `POST /ocr` (raster images
only; PDFs → HTTP 400) by:

- `zones` — JSON array of zone rectangles, or the literal `"auto"` to
  detect zones first;
- `zoneSet` — id or name of a saved zone set.

Detection (`POST /ocr/zones/detect`, and `zones=auto`) downscales,
binarizes (Otsu), and segments text via row/column ink projections into
blocks/columns in reading order — `src/modules/ocr-processing/zone-detect.js`.
Each zone is cropped (Sharp `extract`), pre-processed, and OCRed; the
response adds `zones: [{ name, page, bounds, text, language,
confidence, preprocessing, ... }]` and sets top-level `text` to the
zone texts joined with blank lines (confidence = mean of zone
confidences). Zone sets are CRUD at `/api/v1/ocr/zone-sets`
(in-memory registry, same lifecycle as automation pipelines) and are
managed in the UI under **Zone Templates**; OCR Studio draws zone
overlays on the preview and can run zone OCR with the pre/post options.

## Form templates (PaddleOCR-assisted)

PaddleOCR acts as an AI helper for building **form-extraction
templates** from a sample document:

1. `POST /api/v1/form-templates/detect` (multipart `file`, optional
   `lang` eng/fra/ara) runs PaddleOCR detection+recognition
   (`scripts/paddleocr_detect.py`, spawned via `PADDLE_PYTHON`) and
   proposes fields: label/value pairs (same-line or label-above-value)
   become named fields with relative boxes and sample values
   (`src/modules/ocr-processing/paddle.js:buildFormTemplate`).
2. Save the proposal via `POST /api/v1/form-templates`
   `{ name, proposal }` (or manual `{ name, fields }`); CRUD mirrors
   zone sets at `/api/v1/form-templates` (`form-templates.js`,
   in-memory registry).
3. `POST /ocr/form-extract` (multipart `file` + `templateId`, or
   inline `templateJson`) OCRs the full page once and assigns words to
   fields by box containment — response `{ values, fields[].value }`.
   Raster images only (PDFs → HTTP 400), no pre-processing distortion
   so word boxes stay in template coordinates.

PaddleOCR is optional: without it installed the detect endpoint
returns HTTP 503 with install instructions and nothing else changes.
Install with `pip install -r scripts/requirements-paddle.txt` into
the interpreter named by `PADDLE_PYTHON` (default `python`);
`GET /api/v1/paddle/status` reports availability/version. The UI
exposes the flow in **Zone Templates → Form Templates (PaddleOCR)**.
Templates are also convertible to OCR zones (`templateToZones`) for
use with `POST /ocr { zones }`.

## Predefined Algerian templates

`config/algerian-templates.json` is the catalogue of 21 predefined
Algerian document templates (identity/civil status, corporate/tax,
social security, banking/vehicles — including the biometric national
ID card (CNIBE), birth certificate (EC7/S12), family record book,
trade register (RC), NIF/NIS cards, G50 declaration, Chifa card,
CNAS/CASNOS/CACOBATPH certificates, payslip, RIB/RIP statement,
invoice, carte grise and technical inspection). The module
`src/modules/ocr-processing/algerian-templates.js` compiles each
entry's trilingual anchor regexes and:

- **matches** OCR text (Arabic-only, French-only, bilingual AR–FR or
  English headers) via `POST /api/v1/form-templates/match`
  `{ text }` → ranked `{ key, name, category, score, matchedAnchors }`;
  the PaddleOCR detect endpoint returns the same ranking as
  `suggestions`/`matchedTemplate` over its detections;
- **validates** extracted fields in `POST /ocr/form-extract`
  (`valid` per field: NIN 18 digits, NIF 15/20 digits, NIS 15 digits,
  RC `NN[A-B]NNNNNNN`, RIB/RIP 20 digits, DD/MM/YYYY or YYYY-MM-DD
  dates, VIN, plates) and **normalises** Arabic/French text fields
  through the existing pipelines (`rawValue` keeps the OCR original);
- **seeds** at startup (in `app.js` only, disable with
  `SEED_PREDEFINED_TEMPLATES=false`) read-only `predefined: true`
  form templates and matching zone sets — update/delete return HTTP
  403 and the Zone Templates UI badges them and hides Delete.
  `node scripts/seed-algerian-templates.js` runs the same seeding as a
  CLI smoke check. `POST /ocr/form-extract` with `autoMatch=true`
  picks the matched predefined template from the document's OCR text
  and registers the document under the template key as `docType`
  (visible in Classification).

## Modular pipeline

`app.modular.js` wires the stage libraries (`src/modules/ingestion`,
`validation`, `preprocessing`, `engines`, `pipeline`, `postprocessing`,
`serialization`, `storage`) behind `POST /api/v1/ocr`. It is not the
default entry point and is not exercised by the default Docker image
flow; see `application-structure.md`.
