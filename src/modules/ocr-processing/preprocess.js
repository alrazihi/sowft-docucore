/**
 * Options-driven image pre-processing for OCR, built on sharp.
 * Defaults reproduce the historical default-entry pipeline
 * (resize to 2000px wide, grayscale, normalize, sharpen) so existing
 * callers see no behavior change when no options are supplied.
 */
const sharp = require("sharp");
const { otsuThreshold, binarize, estimateSkewAngle } = require("./pixel-ops");
const { isBmp, decodeBmpToPng } = require("./bmp");

const DEFAULT_PREPROCESS_OPTIONS = {
  width: 2000,
  enlarge: false,
  grayscale: true,
  normalize: true,
  sharpen: true,
  denoise: false,
  invert: false,
  threshold: false,
  deskew: false,
  rotate: 0,
  trim: false,
};

function normalizePreprocessOptions(options = {}) {
  const o = { ...DEFAULT_PREPROCESS_OPTIONS, ...(options || {}) };
  if (typeof o.width !== "number" || !(o.width > 0)) o.width = DEFAULT_PREPROCESS_OPTIONS.width;
  o.width = Math.min(Math.round(o.width), 8000);
  o.enlarge = Boolean(o.enlarge);
  o.grayscale = Boolean(o.grayscale);
  o.normalize = Boolean(o.normalize);
  o.sharpen = Boolean(o.sharpen);
  o.invert = Boolean(o.invert);
  o.deskew = Boolean(o.deskew);
  o.trim = Boolean(o.trim);
  o.rotate = typeof o.rotate === "number" && Number.isFinite(o.rotate) ? o.rotate : 0;
  if (o.denoise === true) o.denoise = 3;
  if (o.denoise !== false && ![3, 5, 7].includes(o.denoise)) o.denoise = false;
  if (o.threshold === true) o.threshold = "auto";
  if (o.threshold !== false && o.threshold !== "auto") {
    o.threshold = typeof o.threshold === "number" ? Math.max(0, Math.min(255, Math.round(o.threshold))) : false;
  }
  return o;
}

async function estimateDeskewCorrection(buffer) {
  const src = isBmp(buffer) ? await decodeBmpToPng(buffer) : buffer;
  const { data, info } = await sharp(src)
    .resize({ width: 800, withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return estimateSkewAngle(data, info.width, info.height);
}

/**
 * @param {Buffer} input image bytes (any sharp-supported format)
 * @param {object} options see DEFAULT_PREPROCESS_OPTIONS
 * @returns {Promise<{buffer: Buffer, steps: string[], skewAngle: number|null}>}
 */
async function preprocessImageBuffer(input, options = {}) {
  const o = normalizePreprocessOptions(options);
  const steps = [];
  let skewAngle = null;
  let buf = Buffer.isBuffer(input) ? input : Buffer.from(input);

  // sharp cannot decode BMP (an advertised upload format); transcode first.
  if (isBmp(buf)) {
    buf = await decodeBmpToPng(buf);
    steps.push("bmp-decode");
  }

  if (o.deskew) {
    try {
      const correction = await estimateDeskewCorrection(buf);
      skewAngle = Math.round(correction * 100) / 100;
      if (Math.abs(correction) >= 0.25) {
        buf = await sharp(buf).rotate(correction, { background: "#ffffff" }).png().toBuffer();
        steps.push(`deskew(${skewAngle})`);
      }
    } catch (err) {
      steps.push("deskew(failed)");
    }
  }
  if (o.rotate) {
    buf = await sharp(buf).rotate(o.rotate, { background: "#ffffff" }).png().toBuffer();
    steps.push(`rotate(${o.rotate})`);
  }

  let img = sharp(buf).resize(o.width, null, { withoutEnlargement: !o.enlarge });
  steps.push(`resize(${o.width})`);
  if (o.grayscale) {
    img = img.grayscale();
    steps.push("grayscale");
  }
  if (o.normalize) {
    img = img.normalize();
    steps.push("normalize");
  }
  if (o.denoise) {
    img = img.median(o.denoise);
    steps.push(`median(${o.denoise})`);
  }
  if (o.invert) {
    img = img.negate({ alpha: false });
    steps.push("invert");
  }
  buf = await img.png().toBuffer();

  if (o.threshold !== false) {
    try {
      const { data, info } = await sharp(buf).grayscale().raw().toBuffer({ resolveWithObject: true });
      const t = o.threshold === "auto" ? otsuThreshold(data) : o.threshold;
      const binary = binarize(data, info.width, info.height, t);
      buf = await sharp(binary, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toBuffer();
      steps.push(`threshold(${t})`);
    } catch (err) {
      steps.push("threshold(failed)");
    }
  }

  img = sharp(buf);
  if (o.sharpen) {
    img = img.sharpen();
    steps.push("sharpen");
  }
  buf = await img.png().toBuffer();

  if (o.trim) {
    try {
      const trimmed = await sharp(buf).trim({ background: "#ffffff", threshold: 8 }).png().toBuffer();
      if (trimmed.length > 0) {
        buf = trimmed;
        steps.push("trim");
      }
    } catch (err) {
      steps.push("trim(skipped)");
    }
  }

  return { buffer: buf, steps, skewAngle };
}

module.exports = {
  DEFAULT_PREPROCESS_OPTIONS,
  normalizePreprocessOptions,
  preprocessImageBuffer,
  estimateDeskewCorrection,
};
