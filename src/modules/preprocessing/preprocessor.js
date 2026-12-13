/**
 * @fileoverview Image preprocessing pipeline using Sharp.
 * @module modules/preprocessing
 *
 * Delegates to the shared ocr-processing engine so modular profiles and
 * the default entry point apply identical pre-processing. Profile keys:
 * resize {width, withoutEnlargement} (legacy) or width/enlarge, plus
 * grayscale, normalize, sharpen, denoise, invert, threshold
 * ("auto"|"adaptive"|number, + adaptiveWindow/adaptiveC), contrast,
 * brightness, gamma, blur, padding, deskew, rotate, trim. Defaults
 * reproduce the historical pipeline (resize 2000, grayscale, normalize,
 * sharpen).
 */
const sharp = require("sharp");
const fs = require("fs");

const { PreprocessingResult } = require("../../contracts/contracts");
const { preprocessImageBuffer } = require("../ocr-processing/preprocess");

class ImagePreprocessor {
  constructor(opts = {}) {
    this.defaults = {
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
      ...opts,
    };
  }

  async preprocess(artifact, profile = {}) {
    const startedAt = Date.now();
    const merged = { ...this.defaults, ...profile };
    const options = {
      width: profile.resize?.width ?? merged.width ?? 2000,
      enlarge: profile.resize?.withoutEnlargement === false ? true : Boolean(merged.enlarge),
      grayscale: merged.grayscale,
      normalize: merged.normalize,
      sharpen: merged.sharpen,
      denoise: merged.denoise,
      invert: merged.invert,
      threshold: merged.threshold,
      adaptiveWindow: merged.adaptiveWindow,
      adaptiveC: merged.adaptiveC,
      contrast: merged.contrast,
      brightness: merged.brightness,
      gamma: merged.gamma,
      blur: merged.blur,
      padding: merged.padding,
      deskew: merged.deskew,
      rotate: merged.rotate,
      trim: merged.trim,
    };

    const input = artifact.buffer ? artifact.buffer : fs.readFileSync(artifact.filePath);
    const { buffer, steps, skewAngle } = await preprocessImageBuffer(input, options);
    const meta = await sharp(buffer).metadata().catch(() => ({}));

    const result = new PreprocessingResult({
      processedBuffer: buffer,
      steps: steps.map((s) => (s.startsWith("resize(") ? "resize" : s)),
      originalWidth: artifact.width || null,
      originalHeight: artifact.height || null,
      processedWidth: meta.width || null,
      processedHeight: meta.height || null,
      format: meta.format || null,
      durationMs: Date.now() - startedAt,
    });
    result.skewAngle = skewAngle;
    return result;
  }
}

module.exports = { ImagePreprocessor };
