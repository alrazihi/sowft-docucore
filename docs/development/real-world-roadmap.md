# Real-world OCR roadmap

Prioritised feature bulks based on recurring pains in companies that
process documents at volume (accounts payable, HR, logistics, public
administration). Each bulk is built, tested, committed and shipped
before the next is suggested, so the list stays grounded in what the
product can actually do today.

## The pains, in order

1. **Scanned PDFs return no text.** Most companies receive invoices
   and forms as image-only PDF scans. Embedded-text extraction alone
   (the previous behaviour) yields empty results for them.
   → **Bulk 1 (this shipment): multi-page scanned-PDF OCR** —
   rasterise each page (MuPDF, WASM: `src/modules/ocr-processing/pdf-raster.js`),
   OCR per page through the normal preprocess/runOcr pipeline, and
   return combined text with per-page results, page count, mean
   confidence and truncation flags (`PDF_OCR_MAX_PAGES`,
   `PDF_RASTER_SCALE`). Text-PDFs keep the exact embedded-text fast
   path (`ocrMode: "embedded"`); scanned files report
   `ocrMode: "raster"`.

2. **The same invoice gets paid twice.** Duplicate submissions via
   email, portal and paper. → **Bulk 2: duplicate detection** —
   file SHA-256 + normalised extracted-text fingerprint + vendor /
   invoice-number / total similarity on registration, with a
   `duplicateOf` warning surfaced in responses and a duplicates queue.
   **Shipped:** fingerprints stored as `metadata.fingerprint` at
   registration (`src/modules/document-repository/duplicates.js`);
   explainable scores (identical-file 100, identical-text 95,
   invoice-ref+amount 85, ref 70, amount+date 55) returned as
   `duplicates[]` on document creation and every OCR path, plus
   `GET /api/v1/documents/:id/duplicates`.

3. **Wrong numbers pass silently.** OCR reads are trusted even when
   arithmetic or identifier checksums fail. → **Bulk 3: cross-field
   validation** — invoice consistency (total ≈ net + tax within
   tolerance), IBAN mod-97, date logic (due after issue), per-field
   confidence routing into the review queue under template-defined
   thresholds.
   **Shipped:** `src/modules/ocr-processing/field-validation.js`
   attaches `validation` (invoice-arithmetic, iban-checksum, rib-key,
   date-order checks with inputs) and `routing` (auto-accept/review
   from document confidence, per-field confidences with template
   `confidenceThreshold` overrides, and validation failures) to every
   OCR response; outcomes persist in registration metadata and
   `AUTO_CREATE_REVIEW_TASKS=true` queues a review task for routed
   documents.

4. **Manual upload bottlenecks.** Staff drag files into the UI.
   → **Bulk 4: hot-folder ingestion** — watch a directory, wait for
   stable files, OCR + route them, move processed files to done/
   error folders with a run log.
   **Shipped:** `src/modules/ingestion/hot-folder.js` polls
   `HOT_FOLDER_DIR` (default entry point only), waits for each file
   to stabilise (size/mtime unchanged across polls for
   `HOT_FOLDER_STABLE_MS`), OCRs it through the normal pipeline
   (duplicates, validation/routing, registration), then moves it to
   `done/` or `error/` (collisions suffixed) with a run log exposed
   at `GET /api/v1/hot-folder/status` (+ `POST …/scan`). Distinct
   from the ingestion pipeline's `FolderWatcher` adapter, which
   performs no OCR. **Next candidate is Bulk 5.**

5. **Results die in the app.** Finance needs CSV/Excel/XML in the
   accounting system. → **Bulk 5: accounting export** — mapped
   CSV/XLSX/XML exports from form-template fields with per-template
   column profiles and scheduled generation.
   **Shipped:** `src/modules/ocr-processing/accounting-export.js`
   renders extracted documents through a column profile (order,
   headers, `;` CSV delimiter default, per-column `number`/`iso-date`
   formatting) to CSV (BOM + CRLF), XML (sanitised tags) or XLSX
   (jszip OpenXML, numeric cells for number columns). `POST
   /api/v1/accounting-export` takes documents + an explicit profile
   or a `templateId` (profile derived from the template's fields);
   `GET /api/v1/accounting-export?templateId=…` exports documents
   registered by form-extract runs of that template (values now
   persisted as `metadata.extractedFields`). Generation is stateless,
   so scheduling is external (call the endpoint from your scheduler).
   **Next candidate is Bulk 6.**

6. **Found documents can't be searched.** → **Bulk 6: full-text
   search** over extracted text with snippet highlighting, filters
   by language/date/template, and saved searches.
   **Shipped:** `src/modules/document-repository/full-text-search.js`
   searches titles, extracted text and persisted form fields with
   Bulk 2 folding (case/accent/Arabic-diacritic insensitive), AND
   term semantics, hit/title/phrase scoring, and word-window snippets
   with exact match offsets. `GET /api/v1/search?q=…` supports
   `lang`, `dateFrom`/`dateTo`, `template` (name or key), `docType`,
   `tenantId`, `limit`/`offset`; deleted documents are excluded.
   Saved searches (name + query + filters) support CRUD —
   `POST/GET /api/v1/search/saved`, `DELETE …/saved/:id` — and are runnable
   via `POST /api/v1/search/saved/:id/run`. **Next candidate is Bulk 7.**

7. **Documents arrive by email.** → **Bulk 7: mailbox ingestion**
   (IMAP): fetch attachments on a schedule, OCR, route by sender/
   subject rules, mark processed mail.

8. **Usage is invisible until the bill arrives.** → **Bulk 8:
   per-tenant quotas and metering** — pages/OCR jobs per tenant per
   month, soft/hard limits with 80% alerts, usage API for billing.

9. **Compliance audits are manual.** → **Bulk 9: audit export +
   erasure** — signed, timestamped audit-trail export per document/
   tenant and a GDPR-style subject erasure that redacts extracted
   text while preserving the audit record.

10. **One engine's misread becomes the record.** → **Bulk 10:
    dual-engine voting** — run Tesseract and PaddleOCR over the same
    page, flag field-level disagreements for review instead of
    silently trusting one engine.

## Status

| Bulk | Feature | State |
|---|---|---|
| 1 | Scanned multi-page PDF OCR | Shipped |
| 2 | Duplicate detection | Shipped |
| 3 | Cross-field validation + confidence routing | Shipped |
| 4 | Hot-folder ingestion | Shipped |
| 5 | Accounting export (CSV/XLSX/XML) | Shipped |
| 6 | Full-text search | Shipped |
| 7 | Mailbox (IMAP) ingestion | Next candidate |
| 8 | Per-tenant quotas/metering | Proposed |
| 9 | Audit export + erasure | Proposed |
| 10 | Dual-engine voting | Proposed |
