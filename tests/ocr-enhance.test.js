/**
 * Enhancement tools tests — adaptive thresholding, contrast/brightness/
 * gamma/blur/padding pre-processing, hyphenation joining post-processing,
 * and per-request Tesseract PSM selection on POST /ocr.
 */
process.env.API_KEYS = "enhance-test-key";
process.env.RBAC_ASSIGNMENTS = "enhance-test-key=admin";
process.env.RATE_LIMIT_MAX = "1000";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { adaptiveBinarize, binarize, otsuThreshold } = require("../src/modules/ocr-processing/pixel-ops");
const { normalizePreprocessOptions, preprocessImageBuffer } = require("../src/modules/ocr-processing/preprocess");
const { joinHyphenatedLines, applyPostProcessing } = require("../src/modules/ocr-processing/postprocess");

async function makeTextImagePng() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400">` +
    `<rect width="100%" height="100%" fill="white"/>` +
    `<text x="60" y="230" font-family="Arial, sans-serif" font-size="120" fill="black">Hello DocuCore</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("adaptive binarize (pixel-ops)", () => {
  it("separates dark text on a brightness gradient where a global threshold struggles", () => {
    const width = 200, height = 100;
    const gray = new Uint8Array(width * height);
    const textRect = { x0: 80, x1: 119, y0: 40, y1: 59 };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bg = 90 + Math.round(x * 0.6); // 90..210 left-to-right
        const inText = x >= textRect.x0 && x <= textRect.x1 && y >= textRect.y0 && y <= textRect.y1;
        gray[y * width + x] = inText ? bg - 70 : bg;
      }
    }
    const adaptive = adaptiveBinarize(gray, width, height, { windowSize: 31, c: 15 });
    let textInk = 0, textTotal = 0, cornerPaper = 0, cornerTotal = 0;
    for (let y = textRect.y0; y <= textRect.y1; y++) {
      for (let x = textRect.x0; x <= textRect.x1; x++) {
        textTotal++;
        if (adaptive[y * width + x] === 0) textInk++;
      }
    }
    for (let y = 0; y < 20; y++) {
      for (let x = 170; x < 200; x++) {
        cornerTotal++;
        if (adaptive[y * width + x] === 255) cornerPaper++;
      }
    }
    assert.ok(textInk / textTotal > 0.9, `text ink recall ${(textInk / textTotal).toFixed(2)}`);
    assert.ok(cornerPaper / cornerTotal > 0.9, `bright corner paper rate ${(cornerPaper / cornerTotal).toFixed(2)}`);

    // Sanity: a plain global binarize at the same image still runs and
    // produces the paper/ink convention (0 = ink, 255 = paper).
    const global = binarize(gray, width, height, otsuThreshold(gray));
    assert.ok(global.includes(0) && global.includes(255));
  });
});

describe("preprocess enhancement options", () => {
  it("normalizes/clamps contrast, brightness, gamma, blur, padding, adaptive params", () => {
    const o = normalizePreprocessOptions({
      contrast: 99, brightness: 0, gamma: 0, blur: true, padding: 9999,
      threshold: "adaptive", adaptiveWindow: 30, adaptiveC: "junk",
    });
    assert.strictEqual(o.contrast, 4);
    assert.strictEqual(o.brightness, 0.25);
    assert.strictEqual(o.gamma, 0.1);
    assert.strictEqual(o.blur, 1.5);
    assert.strictEqual(o.padding, 500);
    assert.strictEqual(o.threshold, "adaptive");
    assert.strictEqual(o.adaptiveWindow, 31);
    assert.strictEqual(o.adaptiveC, 15);
  });

  it("applies enhancement steps and padding grows the canvas", async () => {
    const png = await makeTextImagePng();
    const beforeMeta = await sharp(png).metadata();
    const { buffer, steps } = await preprocessImageBuffer(png, {
      contrast: 1.5, brightness: 0.8, gamma: 1.5, blur: 1, padding: 40, threshold: "adaptive",
    });
    for (const token of ["contrast(1.5)", "brightness(0.8)", "gamma(1.5)", "blur(1)", "padding(40)", "threshold(adaptive31)"]) {
      assert.ok(steps.includes(token), `missing step ${token}; got ${steps.join(",")}`);
    }
    const afterMeta = await sharp(buffer).metadata();
    assert.strictEqual(afterMeta.width, beforeMeta.width + 80);
    assert.strictEqual(afterMeta.height, beforeMeta.height + 80);
  });

  it("defaults reproduce the historical pipeline steps exactly", async () => {
    const png = await makeTextImagePng();
    const { steps } = await preprocessImageBuffer(png);
    assert.deepStrictEqual(steps, ["resize(2000)", "grayscale", "normalize", "sharpen"]);
  });
});

describe("join hyphenated lines (postprocess)", () => {
  it("rejoins words split across line breaks", () => {
    const input = "This is exam-\nple text. Docu-\nCore rocks.";
    assert.strictEqual(joinHyphenatedLines(input), "This is example text. DocuCore rocks.");
    const out = applyPostProcessing({ text: input }, { joinHyphenated: true, collapseWhitespace: true });
    assert.strictEqual(out.text, "This is example text. DocuCore rocks.");
  });

  it("leaves text unchanged when the option is off", () => {
    const input = "exam-\nple";
    assert.strictEqual(applyPostProcessing({ text: input }, {}).text, input);
  });
});

describe("PSM selection (HTTP)", () => {
  const { app, getScheduler } = require("../app");
  let server;
  let base;

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { await getScheduler().terminate(); } catch {}
  });

  async function postOcr(form) {
    const res = await fetch(`${base}/ocr`, { method: "POST", body: form });
    return { status: res.status, body: await res.json() };
  }

  it("applies enhancement preprocess options and echoes psm", { timeout: 300000 }, async () => {
    const form = new FormData();
    form.append("file", new Blob([await makeTextImagePng()], { type: "image/png" }), "enhance.png");
    form.append("lang", "eng");
    form.append("psm", "6");
    form.append("preprocess", JSON.stringify({ contrast: 1.5, gamma: 1.5, padding: 40, threshold: "adaptive" }));
    const { status, body } = await postOcr(form);
    assert.strictEqual(status, 200, `expected 200, got ${status} (${body.error || ""})`);
    assert.match(body.text, /hello/i);
    assert.strictEqual(body.psm, 6);
    assert.ok(body.preprocessing.steps.includes("padding(40)"));
    assert.ok(body.preprocessing.steps.includes("threshold(adaptive31)"));
    assert.ok(body.preprocessing.steps.includes("contrast(1.5)"));
    assert.ok(body.preprocessing.steps.includes("gamma(1.5)"));
  });

  it("rejects an out-of-range psm with 400", async () => {
    const form = new FormData();
    form.append("file", new Blob([await makeTextImagePng()], { type: "image/png" }), "enhance.png");
    form.append("lang", "eng");
    form.append("psm", "99");
    const { status, body } = await postOcr(form);
    assert.strictEqual(status, 400);
    assert.match(body.error, /Unsupported psm/);
  });

  it("omits psm from the response when not requested", { timeout: 300000 }, async () => {
    const form = new FormData();
    form.append("file", new Blob([await makeTextImagePng()], { type: "image/png" }), "enhance.png");
    form.append("lang", "eng");
    const { status, body } = await postOcr(form);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.psm, undefined);
  });
});
