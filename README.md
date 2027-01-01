# WhatsApp Screenshot → Excel (Local)

A local-first contact extraction tool. No database, no paid OCR API, and no account required.

## What is included

- Next.js 14 + TypeScript interface.
- Tesseract.js OCR in the browser (English by default).
- Optional local Python FastAPI + PaddleOCR service for a second OCR pass.
- OCR result comparison and a review-first contact table.
- Manual editing, duplicate highlighting, missing-name `STUDENT` fallback.
- Excel `.xlsx` export and UTF-8-BOM CSV export.
- Phone numbers exported as text to preserve `+` and leading zeroes.

**Accuracy note:** OCR is probabilistic. This project does not promise 100% automatic accuracy. Verify every row against the screenshot before export. Confidence scores are OCR signals, not calibrated probabilities of correctness.

## Requirements

- Node.js 20 LTS recommended.
- npm.
- Python 3.10–3.11 recommended for PaddleOCR service.
- Windows, macOS or Linux.
- Internet is needed once to install packages and download OCR model weights. After installation and model download, processing can be local/offline. Tesseract language data may also be downloaded on first use.

## 1. Start Next.js

From this folder:

```bash
npm install
cp .env.example .env.local
npm run dev
```

On Windows PowerShell, use:

```powershell
Copy-Item .env.example .env.local
```

Open http://localhost:3000.

## 2. Install the optional PaddleOCR service

The browser OCR works without Python. For the independent PaddleOCR pass, open another terminal:

### Windows PowerShell

```powershell
cd python-ocr
py -3.11 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
python server.py
```

### macOS / Linux

```bash
cd python-ocr
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
python server.py
```

The first PaddleOCR run downloads model weights. Keep the service running at `http://127.0.0.1:8000`. The app will use it automatically when available. If it is unavailable, Tesseract-only extraction remains available.

PaddleOCR/PaddlePaddle installation varies by operating system and CPU/GPU. If pip cannot resolve a compatible PaddlePaddle wheel, follow the official PaddleOCR installation instructions for your OS and Python version, then install `paddleocr`.

## 3. Workflow

1. Upload one or more WhatsApp screenshots.
2. Select OCR languages appropriate to your screenshots. Tesseract language data is loaded on demand.
3. Start extraction. Tesseract runs in your browser; PaddleOCR is called only at `127.0.0.1`.
4. Review each row, especially red/amber flags and name-number pairings.
5. Edit names and numbers. Empty names are exported as `STUDENT`.
6. Download Excel or CSV.

## Privacy

- Images are read by the browser and are not sent to a third-party server.
- When the local PaddleOCR service is running, image data is sent only to your own computer at `127.0.0.1`.
- There is no database or persistent upload storage.
- Tesseract.js and OCR model/language files may be downloaded from package/model hosts during setup or first use. For a fully offline environment, pre-download and configure those assets locally.

## Important limitations

- The generic OCR text parser is a starting point. WhatsApp UI layouts vary by device, language, font scale and screenshot type. It cannot always infer which name belongs to which number.
- Some WhatsApp participant lists show a saved contact name on one line and “You” / a phone number / a secondary label on another. You may need to adjust the parser for your exact screenshot layout.
- PaddleOCR language/model availability depends on the installed version. The included service uses PaddleOCR defaults; configure multilingual recognition models for the scripts you need.
- Phone-number validation checks plausible international lengths and formatting; it cannot prove that a number belongs to the displayed person or is active.
- Accuracy must be measured against a manually transcribed test set from your own screenshots.

## Useful official documentation

- Next.js: https://nextjs.org/docs
- Tesseract.js: https://github.com/naptha/tesseract.js
- PaddleOCR: https://github.com/PaddlePaddle/PaddleOCR
- ExcelJS: https://github.com/exceljs/exceljs
