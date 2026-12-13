#!/usr/bin/env python3
"""
PaddleOCR detection helper for Sowft DocuCore.

Runs PaddleOCR (detection + recognition) on a single raster image and
prints one JSON object to stdout:

    {"width": W, "height": H,
     "detections": [{"text": "...", "confidence": 0.98,
                     "box": [x0, y0, x1, y1]}, ...]}

Coordinates are absolute pixels; the Node side normalizes them.
Compatible with both the classic PaddleOCR 2.x API (`ocr.ocr(img)`)
and the 3.x API (`ocr.predict(img)` returning result objects).
All logging goes to stderr so stdout stays machine-readable.

Exit codes: 0 ok, 2 usage/IO error, 3 paddleocr not installed.

Usage:
    python paddleocr_detect.py <image-path> [lang]
    python paddleocr_detect.py --status     # import check, prints version
"""
import json
import os
import sys

# paddlepaddle 3.3.x on Windows crashes in its oneDNN PIR converter
# ("ConvertPirAttribute2RuntimeAttribute not support
# [pir::ArrayAttribute<pir::DoubleAttribute>]", Paddle#77340 /
# PaddleOCR#18119) when PaddleOCR enables MKLDNN on CPU. Disable PIR
# here and MKLDNN in the constructor (see make_ocr).
os.environ.setdefault("FLAGS_enable_pir_api", "0")
os.environ.setdefault("FLAGS_use_mkldnn", "0")


def log(*args):
    print(*args, file=sys.stderr)


def image_size(path):
    try:
        import cv2

        img = cv2.imread(path)
        if img is not None:
            h, w = img.shape[:2]
            return int(w), int(h)
    except Exception:
        pass
    try:
        from PIL import Image

        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:
        pass
    return None, None


LANG_CANDIDATES = {
    "en": ["en", "english"],
    "fr": ["fr", "french"],
    "french": ["french", "fr"],
    "ar": ["ar", "arabic"],
    "arabic": ["arabic", "ar"],
}


def make_ocr(lang):
    from paddleocr import PaddleOCR

    candidates = list(dict.fromkeys(LANG_CANDIDATES.get(lang, [lang]) + ["en"]))
    last_err = None
    for cand in candidates:
        # v3 uses use_textline_orientation; v2 used use_angle_cls; some
        # versions reject unknown kwargs with non-TypeError exceptions,
        # so fall through on any Exception. enable_mkldnn=False avoids
        # the paddlepaddle 3.3.x Windows oneDNN PIR crash (Paddle#77340).
        for kwargs in (
            {"enable_mkldnn": False, "use_textline_orientation": True},
            {"enable_mkldnn": False},
            {"enable_mkldnn": False, "use_angle_cls": True},
            {},
        ):
            try:
                return PaddleOCR(lang=cand, **kwargs)
            except Exception as err:
                last_err = err
        log(f"paddleocr init with lang={cand!r} failed: {last_err}")
    raise last_err


def box_from_poly(poly):
    xs = [float(p[0]) for p in poly]
    ys = [float(p[1]) for p in poly]
    return [min(xs), min(ys), max(xs), max(ys)]


def run_v3(ocr, path):
    """PaddleOCR 3.x predict() -> result objects with rec_* attributes."""
    results = ocr.predict(path)
    detections = []
    for res in results or []:
        texts = getattr(res, "rec_texts", None)
        scores = getattr(res, "rec_scores", None) or []
        polys = (
            getattr(res, "rec_polys", None)
            or getattr(res, "rec_boxes", None)
            or []
        )
        if texts is None and isinstance(res, dict):
            texts = res.get("rec_texts", [])
            scores = res.get("rec_scores", scores)
            polys = res.get("rec_polys") or res.get("rec_boxes") or polys
        for i, text in enumerate(texts or []):
            if i >= len(polys):
                break
            poly = polys[i]
            # rec_boxes are [x0,y0,x1,y1]; rec_polys are 4-point polygons
            # (often numpy arrays of shape (4, 2)).
            poly_list = poly.tolist() if hasattr(poly, "tolist") else poly
            if len(poly_list) == 4 and all(
                not isinstance(c, (list, tuple)) for c in poly_list
            ):
                box = [float(poly_list[0]), float(poly_list[1]), float(poly_list[2]), float(poly_list[3])]
            else:
                box = box_from_poly(poly_list)
            conf = float(scores[i]) if i < len(scores) else 0.0
            detections.append({"text": str(text), "confidence": conf, "box": box})
    return detections


def run_v2(ocr, path):
    """Classic PaddleOCR 2.x ocr() -> nested lists of [box, (text, conf)].

    Newer 3.x ocr() delegates to predict() (dict results, no `cls`
    kwarg); handle both shapes.
    """
    try:
        result = ocr.ocr(path)
    except TypeError:
        result = ocr.ocr(path, cls=True)
    if result and isinstance(result[0], dict):
        return run_v3(ocr, path)
    detections = []
    for page in result or []:
        for item in page or []:
            poly, (text, conf) = item
            detections.append(
                {
                    "text": str(text),
                    "confidence": float(conf),
                    "box": box_from_poly(poly),
                }
            )
    return detections


def main(argv):
    if len(argv) >= 2 and argv[1] == "--status":
        try:
            import paddleocr

            print(paddleocr.__version__)
            return 0
        except Exception as err:
            log(f"paddleocr not available: {err}")
            return 3

    if len(argv) < 2:
        log(__doc__.strip())
        return 2

    path = argv[1]
    lang = argv[2] if len(argv) > 2 else "en"

    try:
        import paddleocr  # noqa: F401
    except Exception as err:
        log(f"paddleocr is not installed: {err}")
        log("Install with: pip install -r scripts/requirements-paddle.txt")
        return 3

    try:
        ocr = make_ocr(lang)
    except Exception as err:
        log(f"failed to initialise PaddleOCR: {err}")
        return 2

    width, height = image_size(path)

    if hasattr(ocr, "predict"):
        try:
            detections = run_v3(ocr, path)
        except Exception as err:
            log(f"predict() failed ({err}); falling back to ocr()")
            detections = run_v2(ocr, path)
    else:
        detections = run_v2(ocr, path)
    detections.sort(key=lambda d: (d["box"][1], d["box"][0]))
    print(json.dumps({"width": width, "height": height, "detections": detections}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
