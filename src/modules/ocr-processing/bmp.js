/**
 * Minimal BMP decoder (uncompressed 24/32-bit BI_RGB, BITMAPINFOHEADER).
 *
 * `.bmp` is an advertised upload format (extension/MIME allowlists in both
 * entry points), but sharp cannot decode BMP, so every BMP upload used to
 * fail content validation with HTTP 400. BMP inputs are transcoded to PNG
 * here before entering the sharp-based pipeline.
 */
const sharp = require("sharp");

function isBmp(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 2 && buffer[0] === 0x42 && buffer[1] === 0x4d; // "BM"
}

async function decodeBmpToPng(buffer) {
  if (!isBmp(buffer)) throw new Error("Not a BMP file");
  if (buffer.length < 54) throw new Error("Truncated BMP header");
  const dataOffset = buffer.readUInt32LE(10);
  const headerSize = buffer.readUInt32LE(14);
  if (headerSize < 40) throw new Error("Unsupported BMP header");
  const width = buffer.readInt32LE(18);
  let height = buffer.readInt32LE(22);
  const planes = buffer.readUInt16LE(26);
  const bpp = buffer.readUInt16LE(28);
  const compression = buffer.readUInt32LE(30);
  if (planes !== 1 || compression !== 0) throw new Error("Unsupported BMP encoding");
  if (bpp !== 24 && bpp !== 32) throw new Error(`Unsupported BMP bit depth: ${bpp}`);
  const topDown = height < 0;
  height = Math.abs(height);
  if (width <= 0 || height <= 0) throw new Error("Invalid BMP dimensions");
  const bytesPerPixel = bpp / 8;
  const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
  if (buffer.length < dataOffset + rowSize * height) throw new Error("Truncated BMP data");

  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const srcRow = dataOffset + (topDown ? y : height - 1 - y) * rowSize;
    const dstRow = y * width * 3;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * bytesPerPixel;
      const d = dstRow + x * 3;
      raw[d] = buffer[s + 2]; // R (BMP stores BGR)
      raw[d + 1] = buffer[s + 1]; // G
      raw[d + 2] = buffer[s]; // B
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

module.exports = { isBmp, decodeBmpToPng };
