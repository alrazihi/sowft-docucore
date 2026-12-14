# Sample OCR test results

Generated sample files in this folder and tested against the running server
(`http://localhost:5000`, `POST /ocr` multipart `file` + `lang`, plus one
`POST /ocr/batch`) on 2026-12-12. Raw machine-readable responses are in
`TEST-RESULTS.json` (written by `test-samples.js`).

Regenerate the files with `generate-samples.ps1` (PNGs, Windows
System.Drawing - correct Arabic shaping) and `generate-pdfs.js` (PDFs,
pdf-lib), then re-run with `node test-samples.js`.

| File | Lang sent | HTTP | Confidence | Extracted text vs expected |
|------|-----------|------|------------|----------------------------|
| `english.png` | `eng` | 200 | 94% | Exact: "Hello DocuCore Multilingual OCR Service English Arabic French" |
| `french.png` | `fra` | 200 | 95% | Exact incl. accents: "Bonjour tout le monde Le café français coûte très cher à Noël" |
| `arabic.png` | `ara` | 200 | 92% | Exact: "المستند العربي نص مهم للاختبار والتحقق" (`containsArabic: true`, `direction: rtl`) |
| `mixed-en-ar.png` | `eng+ara` | 200 | 93% | Exact: "Hello DocuCore المستند العربي English and Arabic together" (`direction: mixed`) |
| `text-en-fr.pdf` | `eng` | 200 | 0%* | Exact embedded text: "Hello DocuCore This is a text-based sample PDF. Le café français coûte très cher à Noël. Bonjour tout le monde." (`pages: 1`) |
| `scan-arabic.pdf` | `ara` | 200 | raster OCR | Arabic text recovered by rasterising the page (`ocrMode: raster`, `pages: 1`) — previously empty, see below |

\* Text PDFs are handled by embedded-text extraction (`pdf-parse`), not OCR, so
confidence is reported as 0 and the low-confidence warning fires even when
the extracted text is exact (`ocrMode: embedded`). Image-only (scanned)
PDFs like `scan-arabic.pdf` have no text layer, so they are now rasterised
page by page (MuPDF) and OCR'd (`ocrMode: raster`, capped by
`PDF_OCR_MAX_PAGES`, default 10). Verified by `tests/pdf-raster-ocr.test.js`.

## Batch test

`POST /ocr/batch` with `english.png`, `french.png`, `arabic.png` and
`lang=eng+ara+fra`: HTTP 200, `processed: 3`, all three files returned.

- `english.png`: exact text, 94%
- `french.png`: "Bonjour tout le monde Le café francais coûte tres cher a Noél", 94%
  (a few accents dropped under the combined-language worker, vs exact under `fra`-only)
- `arabic.png`: exact text, 92%, `direction: rtl`

## Notes

- The first Arabic PNG generation clipped the Arabic lines off the right
  edge of the canvas (GDI `DirectionRightToLeft` flag), so OCR on that file
  returned only fragments at 36%. Fixed by right-aligning without that flag
  and rendering Arabic in Tahoma. The files in this folder are the fixed
  versions.
- Uploads are rate-limited (`RATE_LIMIT_MAX` default 20 per 15 min); the
  test server for this run was started with `RATE_LIMIT_MAX=1000`.
