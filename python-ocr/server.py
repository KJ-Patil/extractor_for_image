from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from paddleocr import PaddleOCR
from PIL import Image, ImageEnhance, ImageOps
import io
import numpy as np
import logging

logging.basicConfig(level=logging.INFO)
app = FastAPI(title="Local PaddleOCR service", version="1.0.0")

# Local-only CORS origin. The web UI is expected at localhost:3000.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

ocr_engine = None

@app.on_event("startup")
def load_model():
    global ocr_engine
    # PaddleOCR 2.x API. This downloads model weights on first startup.
    # For multilingual text, use a compatible multilingual model/configuration
    # as documented by the installed PaddleOCR version.
    try:
        ocr_engine = PaddleOCR(
            use_angle_cls=True,
            lang="en",
            show_log=False,
            det_limit_side_len=2560,
            det_limit_type="max",
            det_db_unclip_ratio=1.25,
            det_db_box_thresh=0.35,
            det_db_thresh=0.2,
            det_db_score_mode="slow",
            use_dilation=True,
        )
        logging.info("PaddleOCR model loaded with screenshot tuning.")
    except TypeError:
        logging.warning("Tuned PaddleOCR args unsupported; falling back to default config.")
        try:
            ocr_engine = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
            logging.info("PaddleOCR model loaded (default config).")
        except Exception:
            logging.exception("PaddleOCR initialization failed.")
            ocr_engine = None
    except Exception:
        logging.exception("PaddleOCR initialization failed.")
        ocr_engine = None


def preprocess_image(raw: bytes) -> tuple[np.ndarray, float]:
    image = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
    min_dim = min(image.width, image.height)
    max_dim = max(image.width, image.height)
    target_scale = 2.0 if min_dim < 1000 else (1.5 if min_dim < 1400 else 1.0)
    scale = min(target_scale, 3200.0 / max(1, max_dim))
    if scale > 1.05:
        image = image.resize(
            (int(round(image.width * scale)), int(round(image.height * scale))),
            Image.Resampling.LANCZOS,
        )
    else:
        scale = 1.0
    image = ImageOps.autocontrast(image, cutoff=1)
    image = ImageEnhance.Contrast(image).enhance(1.25)
    image = ImageEnhance.Sharpness(image).enhance(1.2)
    return np.array(image), scale

@app.get("/health")
def health():
    return {"ok": ocr_engine is not None, "engine": "PaddleOCR"}

@app.post("/ocr")
async def recognize(file: UploadFile = File(...)):
    global ocr_engine
    if ocr_engine is None:
        raise HTTPException(status_code=503, detail="PaddleOCR model is not available")
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="Upload an image file")
    raw = await file.read()
    if len(raw) > 15 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image too large (15 MB limit)")
    try:
        image_np, scale = preprocess_image(raw)
        result = ocr_engine.ocr(image_np, cls=True)
        lines = []
        for page in (result or []):
            for item in (page or []):
                try:
                    box, recognition = item
                    text, confidence = recognition
                    xs = [p[0] / scale for p in box]
                    ys = [p[1] / scale for p in box]
                    lines.append({
                        "text": str(text),
                        "confidence": float(confidence),
                        "bbox": {
                            "x0": int(min(xs)), "y0": int(min(ys)),
                            "x1": int(max(xs)), "y1": int(max(ys))
                        }
                    })
                except (TypeError, ValueError, IndexError):
                    continue
        # Reading order: group lines on the same visual row, then left-to-right.
        lines.sort(key=lambda line: (line["bbox"]["y0"] // 10, line["bbox"]["x0"]))
        return {"engine": "PaddleOCR", "lines": lines, "text": "\n".join(x["text"] for x in lines)}
    except Exception as exc:
        logging.exception("OCR request failed")
        raise HTTPException(status_code=500, detail=f"OCR processing failed: {exc}")
