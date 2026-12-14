/**
 * MobileScan — scan a document with the phone/rear camera and hand the
 * captured PNG to the caller as a File (same shape as a file-picker
 * selection, so existing upload/OCR flows work unchanged).
 *
 * Live capture uses getUserMedia (requires a secure context:
 * https:// or http://localhost). Where that is unavailable (plain-HTTP
 * LAN addresses, denied permission, no camera), callers fall back to
 * native file inputs — pair this with `capture="environment"` on
 * <input type="file"> elements so mobile browsers offer the camera in
 * the picker too. Capturing via canvas -> PNG also sidesteps HEIC
 * photos from phones that sharp may not decode.
 */
(function (global) {
  "use strict";

  const MAX_WIDTH = 1920;

  function isSupported() {
    return (
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      (global.isSecureContext === undefined || global.isSecureContext === true)
    );
  }

  function scanFileName(date) {
    const d = date || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `scan-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
  }

  /** Draw the current video frame to a PNG File (max MAX_WIDTH px wide). */
  function captureFrame(video) {
    return new Promise((resolve, reject) => {
      if (!video || !video.videoWidth) return reject(new Error("Camera not ready yet"));
      const scale = Math.min(1, MAX_WIDTH / video.videoWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob) return reject(new Error("Could not encode the captured photo"));
        resolve(new File([blob], scanFileName(), { type: "image/png", lastModified: Date.now() }));
      }, "image/png");
    });
  }

  /**
   * Open the live-camera overlay.
   * @param {(file: File) => void} onCapture called with the scanned PNG when the user confirms.
   * @param {{title?: string}} [options]
   * @returns {boolean} false when live capture is unavailable in this context.
   */
  function openCamera(onCapture, options) {
    const opts = options || {};
    if (!isSupported()) return false;
    if (document.getElementById("mobileScanOverlay")) return true;

    let stream = null;
    let facing = "environment";
    let capturedFile = null;
    let destroyed = false;

    const overlay = document.createElement("div");
    overlay.id = "mobileScanOverlay";
    overlay.className = "scan-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-label", opts.title || "Scan document with camera");
    overlay.innerHTML = `
      <div class="scan-panel">
        <div class="scan-head">
          <strong>${opts.title || "Scan document"}</strong>
          <button type="button" class="btn sm" id="msCancel">Cancel</button>
        </div>
        <div class="scan-stage">
          <video id="msVideo" autoplay muted playsinline></video>
          <img id="msPreview" class="d-none" alt="Captured document preview">
        </div>
        <div class="alert error d-none" id="msError"></div>
        <p class="small text-muted scan-hint">Point the rear camera at the document, keep it flat and well lit, then capture.</p>
        <div class="scan-controls" id="msLiveControls">
          <button type="button" class="btn sm" id="msSwitch">Switch camera</button>
          <button type="button" class="btn sm d-none" id="msTorch">Torch</button>
          <button type="button" class="btn primary" id="msCaptureBtn">Capture</button>
        </div>
        <div class="scan-controls d-none" id="msReviewControls">
          <button type="button" class="btn sm" id="msRetake">Retake</button>
          <button type="button" class="btn primary" id="msUseBtn">Use photo</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("scan-open");

    const video = overlay.querySelector("#msVideo");
    const preview = overlay.querySelector("#msPreview");
    const errorEl = overlay.querySelector("#msError");
    const liveControls = overlay.querySelector("#msLiveControls");
    const reviewControls = overlay.querySelector("#msReviewControls");
    const torchBtn = overlay.querySelector("#msTorch");

    function showError(message) {
      errorEl.textContent = message;
      errorEl.classList.remove("d-none");
    }

    function stopStream() {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    function cleanup() {
      destroyed = true;
      stopStream();
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("scan-open");
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }

    function onKey(e) {
      if (e.key === "Escape") cleanup();
    }
    document.addEventListener("keydown", onKey);

    async function startCamera() {
      stopStream();
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } },
          audio: false,
        });
        if (destroyed) { stopStream(); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});
        const track = stream.getVideoTracks()[0];
        const caps = track && typeof track.getCapabilities === "function" ? track.getCapabilities() : {};
        torchBtn.classList.toggle("d-none", !caps.torch);
      } catch (err) {
        if (destroyed) return;
        const denied = err && (err.name === "NotAllowedError" || err.name === "SecurityError");
        showError(denied
          ? "Camera permission was denied. Allow camera access in your browser settings, or use “Select files” to take a photo with your camera app instead."
          : "Could not start the camera (" + (err && err.message ? err.message : "unknown error") + "). You can use “Select files” and choose the camera there.");
      }
    }

    overlay.querySelector("#msCancel").addEventListener("click", cleanup);
    overlay.querySelector("#msSwitch").addEventListener("click", () => {
      facing = facing === "environment" ? "user" : "environment";
      startCamera();
    });
    torchBtn.addEventListener("click", async () => {
      const track = stream && stream.getVideoTracks()[0];
      if (!track) return;
      try {
        const settings = track.getSettings();
        await track.applyConstraints({ advanced: [{ torch: !settings.torch }] });
      } catch (_) { /* torch is best-effort */ }
    });
    overlay.querySelector("#msCaptureBtn").addEventListener("click", async () => {
      try {
        capturedFile = await captureFrame(video);
        preview.src = URL.createObjectURL(capturedFile);
        preview.classList.remove("d-none");
        video.classList.add("d-none");
        liveControls.classList.add("d-none");
        reviewControls.classList.remove("d-none");
        stopStream();
      } catch (err) {
        showError(err.message || "Capture failed");
      }
    });
    overlay.querySelector("#msRetake").addEventListener("click", () => {
      if (preview.src) URL.revokeObjectURL(preview.src);
      preview.removeAttribute("src");
      capturedFile = null;
      preview.classList.add("d-none");
      video.classList.remove("d-none");
      reviewControls.classList.add("d-none");
      liveControls.classList.remove("d-none");
      startCamera();
    });
    overlay.querySelector("#msUseBtn").addEventListener("click", () => {
      const file = capturedFile;
      cleanup();
      if (file && typeof onCapture === "function") onCapture(file);
    });

    startCamera();
    return true;
  }

  global.MobileScan = { isSupported, openCamera, captureFrame, scanFileName, MAX_WIDTH };
})(typeof window !== "undefined" ? window : globalThis);
