# OCR Accuracy Report — samples

Generated 2026-12-12T23:16:36.371Z against local server (app.js, port 5001). Ground truths from `samples/generate-samples.ps1` / `generate-pdfs.js`.

Metrics: **CER** = character error rate (Levenshtein on whitespace-normalized text ÷ truth length; lower is better), **WER** = word error rate, **Exact** = normalized strings identical, **Conf** = confidence reported by the service. Formats JPG (q90) / TIFF / BMP (24-bit) were converted from the PNG samples with sharp (BMP written by a minimal encoder).

## Summary by format (expected language, single-language images)

| Format | Cases | Exact | Avg CER | Avg WER |
|---|---|---|---|---|
| PNG | 4 | 4/4 | 0.0% | 0.0% |
| JPG | 4 | 4/4 | 0.0% | 0.0% |
| TIFF | 4 | 4/4 | 0.0% | 0.0% |
| BMP | 4 | 4/4 | 0.0% | 0.0% |

Kitchen-sink `eng+ara+fra` average CER (all images/formats): **1.2%** vs expected-language single/combo runs.

## Full matrix

| File | Lang | HTTP | Exact | CER | WER | Conf | ms |
|---|---|---|---|---|---|---|---|
| english.png | eng | 200 | yes | 0.0% | 0.0% | 94 | 853 |
| english.png | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 94 | 1545 |
| english.jpg | eng | 200 | yes | 0.0% | 0.0% | 94 | 610 |
| english.jpg | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 94 | 570 |
| english.tiff | eng | 200 | yes | 0.0% | 0.0% | 94 | 478 |
| english.tiff | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 94 | 472 |
| english.bmp | eng | 200 | yes | 0.0% | 0.0% | 94 | 498 |
| english.bmp | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 94 | 529 |
| english.png | fra | 200 | yes | 0.0% | 0.0% | 94 | 883 |
| french.png | fra | 200 | yes | 0.0% | 0.0% | 95 | 516 |
| french.png | eng+ara+fra | 200 | no | 6.6% | 33.3% | 94 | 756 |
| french.jpg | fra | 200 | yes | 0.0% | 0.0% | 95 | 375 |
| french.jpg | eng+ara+fra | 200 | no | 6.6% | 33.3% | 94 | 656 |
| french.tiff | fra | 200 | yes | 0.0% | 0.0% | 95 | 357 |
| french.tiff | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 95 | 622 |
| french.bmp | fra | 200 | yes | 0.0% | 0.0% | 95 | 417 |
| french.bmp | eng+ara+fra | 200 | no | 6.6% | 33.3% | 94 | 704 |
| french.png | eng | 200 | no | 8.2% | 41.7% | 92 | 543 |
| arabic.png | ara | 200 | yes | 0.0% | 0.0% | 92 | 534 |
| arabic.png | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 92 | 556 |
| arabic.jpg | ara | 200 | yes | 0.0% | 0.0% | 92 | 326 |
| arabic.jpg | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 92 | 380 |
| arabic.tiff | ara | 200 | yes | 0.0% | 0.0% | 91 | 224 |
| arabic.tiff | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 91 | 311 |
| arabic.bmp | ara | 200 | yes | 0.0% | 0.0% | 92 | 434 |
| arabic.bmp | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 92 | 597 |
| arabic.png | eng | 200 | no | 89.5% | 100.0% | 25 | 677 |
| mixed.png | eng+ara | 200 | yes | 0.0% | 0.0% | 93 | 1898 |
| mixed.png | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 93 | 864 |
| mixed.jpg | eng+ara | 200 | yes | 0.0% | 0.0% | 93 | 798 |
| mixed.jpg | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 93 | 810 |
| mixed.tiff | eng+ara | 200 | yes | 0.0% | 0.0% | 93 | 795 |
| mixed.tiff | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 93 | 824 |
| mixed.bmp | eng+ara | 200 | yes | 0.0% | 0.0% | 93 | 878 |
| mixed.bmp | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 93 | 940 |
| mixed.png | eng | 200 | no | 24.6% | 25.0% | 75 | 670 |
| text-en-fr.pdf | eng | 200 | yes | 0.0% | 0.0% | 0 | 213 |
| text-en-fr.pdf | fra | 200 | yes | 0.0% | 0.0% | 0 | 18 |
| text-en-fr.pdf | eng+fra | 200 | yes | 0.0% | 0.0% | 0 | 16 |
| text-en-fr.pdf | eng+ara+fra | 200 | yes | 0.0% | 0.0% | 0 | 14 |
| scan-arabic.pdf | ara | 200 | no | 100.0% | 100.0% | 0 | 10 |
| scan-arabic.pdf | eng+ara+fra | 200 | no | 100.0% | 100.0% | 0 | 9 |

## Batch endpoint (eng+ara+fra)

| File | Exact | CER | WER | Conf |
|---|---|---|---|---|
| english.png | yes | 0.0% | 0.0% | 94 |
| french.png | no | 6.6% | 33.3% | 94 |
| arabic.png | yes | 0.0% | 0.0% | 92 |

## Mismatches (expected-language runs that were not exact)

- **french.png** (eng+ara+fra): pred="Bonjour tout le monde Le café francais coûte tres cher a Noél" truth="Bonjour tout le monde Le café français coûte très cher à Noël"
- **french.jpg** (eng+ara+fra): pred="Bonjour tout le monde Le café francais coûte tres cher a Noél" truth="Bonjour tout le monde Le café français coûte très cher à Noël"
- **french.bmp** (eng+ara+fra): pred="Bonjour tout le monde Le café francais coûte tres cher a Noél" truth="Bonjour tout le monde Le café français coûte très cher à Noël"

## Notes

- `scan-arabic.pdf` is an image-only PDF: the service extracts embedded text only (no page rendering/OCR), so empty output is the known limitation, not an accuracy failure of the image OCR path.
- `text-en-fr.pdf` extraction is language-independent (embedded text); confidence reported as 0 by design for PDFs.

## Findings

- **Format-independent at the expected language.** PNG, JPG (q90), TIFF and
  BMP all produce *exact* matches (CER 0.0%, WER 0.0%) on all four images,
  and the reported confidence is constant per language across formats
  (eng 94, fra 95, ara 92, mixed eng+ara 93). Decoding format does not
  affect accuracy once the image reaches Tesseract.
- **Kitchen-sink `eng+ara+fra` costs French accents.** Exact everywhere
  except French on PNG/JPG/BMP (CER 6.6%, WER 33.3%): `français→francais`,
  `très→tres`, `à→a`, `Noël→Noél`. TIFF happened to stay exact. Average
  CER across all kitchen-sink runs: 1.2%. Pass the correct single language
  when it is known.
- **Wrong-language spot checks degrade as expected:** English read as
  French stays exact (shared Latin glyphs); French read as English loses
  accents (CER 8.2%); Arabic read as English is garbage (CER 89.5%) but
  reported confidence drops to 25, so the confidence warning flags it;
  the mixed EN/AR page read as English-only loses the Arabic line
  (CER 24.6%, conf 75).
- **Text PDF is exact for every language value** (embedded-text
  extraction; confidence 0 by design).
- **Image-only PDF returns empty text with HTTP 200** — the known
  limitation (no PDF page rendering/OCR), not an image-OCR accuracy issue.
- **BMP defect found and fixed during this measurement:** `.bmp` was
  allowlisted (extension + MIME) but sharp cannot decode BMP, so every
  BMP upload failed validation with HTTP 400 `File content is not a valid
  image` (and browsers sending `image/x-ms-bmp` were rejected outright).
  Fixed by transcoding BMP→PNG before the sharp pipeline
  (`src/modules/ocr-processing/bmp.js`, wired into content validation in
  both entry points and into `preprocessImageBuffer`) plus the
  `image/x-bmp`/`image/x-ms-bmp` MIME aliases. The BMP rows above are
  from the re-run after the fix and are exact in all languages.
