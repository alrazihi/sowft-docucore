/**
 * PDF page rasterisation for scanned (image-only) PDFs.
 *
 * Embedded-text extraction (pdf-parse) returns "" for scanned pages,
 * so companies' scanned invoices/forms produced no OCR text at all.
 * MuPDF (WASM build, ESM-only upstream) renders each page to PNG via
 * a lazy dynamic import; if the package cannot be loaded the caller
 * degrades to embedded-text-only behaviour instead of failing.
 *
 * @module modules/ocr-processing/pdf-raster
 */

let mupdfPromise = null;

function loadMupdf() {
  if (!mupdfPromise) {
    mupdfPromise = import("mupdf").catch((err) => {
      mupdfPromise = null;
      throw err;
    });
  }
  return mupdfPromise;
}

function toUint8Array(buffer) {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
}

/**
 * Count pages without rasterising (cheap; used for text PDFs whose
 * page count the embedded-text path would otherwise report as 1).
 * Returns 0 when MuPDF is unavailable or the input is not a PDF.
 */
async function pdfPageCount(buffer) {
  try {
    const mupdf = await loadMupdf();
    const doc = mupdf.Document.openDocument(toUint8Array(buffer), "application/pdf");
    return doc.countPages();
  } catch {
    return 0;
  }
}

/**
 * Rasterise up to `maxPages` pages of a PDF to PNG buffers.
 *
 * @param {Buffer|Uint8Array} buffer raw PDF bytes
 * @param {object} [options]
 * @param {number} [options.maxPages=10] hard cap on rendered pages
 * @param {number} [options.scale=2] MuPDF zoom (2 ≈ 144 dpi — good OCR input)
 * @returns {Promise<{available:boolean, pageCount:number,
 *   pages:Array<{page:number, png:Buffer}>, truncated:boolean, error?:string}>}
 *   `available:false` means MuPDF could not be loaded at all;
 *   `error` is set when the document itself could not be opened.
 */
async function rasterizePdfPages(buffer, { maxPages = 10, scale = 2 } = {}) {
  let mupdf;
  try {
    mupdf = await loadMupdf();
  } catch {
    return { available: false, pageCount: 0, pages: [], truncated: false };
  }
  try {
    const doc = mupdf.Document.openDocument(toUint8Array(buffer), "application/pdf");
    const pageCount = doc.countPages();
    const cap = Number.isFinite(Number(maxPages)) ? Math.floor(Number(maxPages)) : 10;
    const limit = Math.max(0, Math.min(pageCount, cap));
    const zoom = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 2;
    const matrix = mupdf.Matrix.scale(zoom, zoom);
    const pages = [];
    for (let i = 0; i < limit; i += 1) {
      const pixmap = doc.loadPage(i).toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
      pages.push({ page: i + 1, png: Buffer.from(pixmap.asPNG()) });
    }
    return { available: true, pageCount, pages, truncated: pageCount > limit };
  } catch (err) {
    return { available: true, pageCount: 0, pages: [], truncated: false, error: err.message };
  }
}

module.exports = { rasterizePdfPages, pdfPageCount };
