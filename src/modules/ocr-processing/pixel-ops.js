/**
 * Pixel-level helpers for OCR pre-processing and zone detection.
 * All functions operate on single-channel grayscale buffers
 * (Uint8Array/Buffer of length width*height, row-major).
 */

/** Otsu's method: threshold (0-255) minimizing intra-class variance. */
function otsuThreshold(gray) {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  if (total === 0) return 128;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const variance = wB * wF * (mB - mF) * (mB - mF);
    if (variance > maxVar) {
      maxVar = variance;
      threshold = t;
    }
  }
  return threshold;
}

/** Binarize: pixels <= threshold become ink (0), others paper (255). */
function binarize(gray, width, height, threshold) {
  const out = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) out[i] = gray[i] <= threshold ? 0 : 255;
  return out;
}

/**
 * Adaptive (local-mean) binarization via an integral image: a pixel is
 * ink when it is darker than the mean of its windowSize×windowSize
 * neighborhood minus c. Handles uneven lighting/shadows that defeat a
 * single global threshold. Output convention matches binarize().
 */
function adaptiveBinarize(gray, width, height, { windowSize = 31, c = 15 } = {}) {
  const out = new Uint8Array(width * height);
  if (!width || !height) return out;
  let win = Math.round(Number(windowSize));
  if (!(win >= 3)) win = 31;
  if (win % 2 === 0) win += 1;
  const cc = Math.max(0, Number(c) || 0);
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const base = y * width;
    const iBase = (y + 1) * (width + 1);
    const iPrev = y * (width + 1);
    for (let x = 0; x < width; x++) {
      rowSum += gray[base + x];
      integral[iBase + x + 1] = integral[iPrev + x + 1] + rowSum;
    }
  }
  const half = Math.floor(win / 2);
  const stride = width + 1;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height - 1, y + half);
    const base = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width - 1, x + half);
      const sum =
        integral[(y1 + 1) * stride + x1 + 1] -
        integral[y0 * stride + x1 + 1] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];
      const mean = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
      out[base + x] = gray[base + x] < mean - cc ? 0 : 255;
    }
  }
  return out;
}

/** Ink mask (1/0) from grayscale using an explicit or Otsu threshold. */
function inkMask(gray, width, height, threshold) {
  const t = threshold == null ? otsuThreshold(gray) : threshold;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) mask[i] = gray[i] <= t ? 1 : 0;
  return { mask, threshold: t };
}

/** Row projection: ink pixel count per row. */
function rowProjection(mask, width, height) {
  const rows = new Array(height).fill(0);
  for (let y = 0; y < height; y++) {
    let count = 0;
    const base = y * width;
    for (let x = 0; x < width; x++) count += mask[base + x];
    rows[y] = count;
  }
  return rows;
}

/** Column projection: ink pixel count per column. */
function columnProjection(mask, width, height) {
  const cols = new Array(width).fill(0);
  for (let y = 0; y < height; y++) {
    const base = y * width;
    for (let x = 0; x < width; x++) if (mask[base + x]) cols[x]++;
  }
  return cols;
}

/**
 * Estimate the correction angle (degrees) that deskews the image when
 * applied via sharp.rotate(angle). Maximizes the variance of the row
 * projection histogram after rotating ink-point coordinates; text lines
 * align horizontally at the true angle, producing a peaky histogram.
 */
function estimateSkewAngle(gray, width, height, { maxAngle = 12, threshold = null } = {}) {
  const { mask } = inkMask(gray, width, height, threshold);
  // Collect every ink point (subsampling rows/columns at a fixed stride
  // aliases the histogram and creates a fake peak at angle 0). Cap the
  // point count by striding the collected list for very dense images.
  const allX = [];
  const allY = [];
  for (let y = 0; y < height; y++) {
    const base = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[base + x]) {
        allX.push(x);
        allY.push(y);
      }
    }
  }
  if (allX.length < 50) return 0;
  const stride = Math.max(1, Math.ceil(allX.length / 60000));
  const xs = [];
  const ys = [];
  for (let i = 0; i < allX.length; i += stride) {
    xs.push(allX[i]);
    ys.push(allY[i]);
  }

  function score(angleDeg) {
    const rad = (angleDeg * Math.PI) / 180;
    const sin = Math.sin(rad);
    const cos = Math.cos(rad);
    const hist = new Map();
    for (let i = 0; i < xs.length; i++) {
      const yr = Math.round(xs[i] * sin + ys[i] * cos);
      hist.set(yr, (hist.get(yr) || 0) + 1);
    }
    let s = 0;
    for (const c of hist.values()) s += c * c;
    return s;
  }

  let bestAngle = 0;
  let bestScore = -1;
  for (let a = -maxAngle; a <= maxAngle; a += 0.5) {
    const s = score(a);
    if (s > bestScore) {
      bestScore = s;
      bestAngle = a;
    }
  }
  for (let a = bestAngle - 0.5; a <= bestAngle + 0.5; a += 0.25) {
    const s = score(a);
    if (s > bestScore) {
      bestScore = s;
      bestAngle = a;
    }
  }
  // score() rotates point coordinates by +bestAngle (x right, y down),
  // which levels text lines that were skewed clockwise by -bestAngle.
  // sharp.rotate(positive) rotates clockwise, so the correction to
  // apply is bestAngle itself.
  return bestAngle;
}

module.exports = {
  otsuThreshold,
  binarize,
  adaptiveBinarize,
  inkMask,
  rowProjection,
  columnProjection,
  estimateSkewAngle,
};
