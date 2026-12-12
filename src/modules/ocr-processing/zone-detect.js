/**
 * Automatic text-zone detection via projection profiles.
 *
 * The image is downscaled, binarized (Otsu), and segmented using row /
 * column ink projections: text lines are grouped into blocks (small
 * vertical gaps, overlapping x-ranges), and blocks are split into
 * columns at wide empty gutters. Zones are returned in reading order
 * (top-to-bottom, then left-to-right) with coordinates relative to the
 * original image size (0..1), ready to feed zone OCR or the zone-set
 * registry.
 */
const sharp = require("sharp");
const { inkMask, rowProjection, columnProjection } = require("./pixel-ops");

function findRuns(projection, minGap) {
  const runs = [];
  let start = -1;
  let gap = 0;
  for (let i = 0; i < projection.length; i++) {
    if (projection[i] > 0) {
      if (start === -1) start = i;
      gap = 0;
    } else if (start !== -1) {
      gap++;
      if (gap > minGap) {
        runs.push([start, i - gap]);
        start = -1;
        gap = 0;
      }
    }
  }
  if (start !== -1) runs.push([start, projection.length - 1 - (gap > minGap ? gap : 0)]);
  return runs.filter(([a, b]) => b >= a);
}

function bboxInRows(mask, width, y0, y1, x0 = 0, x1 = width - 1) {
  let minX = x1;
  let maxX = x0;
  for (let y = y0; y <= y1; y++) {
    const base = y * width;
    for (let x = x0; x <= x1; x++) {
      if (mask[base + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
  }
  if (minX > maxX) return null;
  return { x0: minX, x1: maxX, y0, y1 };
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
}

function splitColumns(mask, width, block, gutterWidth) {
  const cols = [];
  for (let x = block.x0; x <= block.x1; x++) {
    let c = 0;
    for (let y = block.y0; y <= block.y1; y++) if (mask[y * width + x]) c++;
    cols.push(c);
  }
  const local = findRuns(cols, gutterWidth - 1);
  if (local.length <= 1) return [block];
  const out = [];
  for (const [lx0, lx1] of local) {
    const bx = bboxInRows(mask, width, block.y0, block.y1, block.x0 + lx0, block.x0 + lx1);
    if (bx) out.push({ ...bx, y0: block.y0, y1: block.y1 });
  }
  return out.length ? out : [block];
}

/**
 * @param {Buffer} buffer raster image bytes
 * @param {object} options { maxWidth, mergeGap, columnGutter, padding, minHeight }
 * @returns {Promise<{width: number, height: number, zones: Array}>}
 */
async function detectTextZones(buffer, options = {}) {
  const opts = {
    maxWidth: 1000,
    mergeGap: 18,
    columnGutter: 48,
    padding: 6,
    minHeight: 8,
    ...options,
  };
  const meta = await sharp(buffer).metadata();
  if (!meta.width || !meta.height) throw new Error("Could not read image dimensions");

  const { data, info } = await sharp(buffer)
    .resize({ width: opts.maxWidth, withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const { mask } = inkMask(data, W, H);

  const rows = rowProjection(mask, W, H);
  const lineRuns = findRuns(rows, 2);
  const lines = [];
  for (const [y0, y1] of lineRuns) {
    if (y1 - y0 + 1 < 2) continue;
    const bb = bboxInRows(mask, W, y0, y1);
    if (bb) lines.push(bb);
  }

  const blocks = [];
  for (const line of lines) {
    const prev = blocks[blocks.length - 1];
    if (prev) {
      const vGap = line.y0 - prev.y1 - 1;
      const hOverlap = overlap(prev.x0, prev.x1, line.x0, line.x1);
      const minW = Math.min(prev.x1 - prev.x0 + 1, line.x1 - line.x0 + 1);
      if (vGap <= opts.mergeGap && minW > 0 && hOverlap / minW >= 0.3) {
        prev.y1 = line.y1;
        prev.x0 = Math.min(prev.x0, line.x0);
        prev.x1 = Math.max(prev.x1, line.x1);
        continue;
      }
    }
    blocks.push({ ...line });
  }

  let boxes = [];
  for (const block of blocks) {
    boxes.push(...splitColumns(mask, W, block, opts.columnGutter));
  }
  boxes = boxes.filter((b) => b.y1 - b.y0 + 1 >= opts.minHeight);
  boxes.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

  const pad = opts.padding;
  const zones = boxes.map((b, i) => {
    const x0 = Math.max(0, b.x0 - pad);
    const y0 = Math.max(0, b.y0 - pad);
    const x1 = Math.min(W - 1, b.x1 + pad);
    const y1 = Math.min(H - 1, b.y1 + pad);
    return {
      name: `zone_${i + 1}`,
      page: 1,
      x: x0 / W,
      y: y0 / H,
      width: (x1 - x0 + 1) / W,
      height: (y1 - y0 + 1) / H,
    };
  });

  return { width: meta.width, height: meta.height, zones };
}

module.exports = { detectTextZones };
