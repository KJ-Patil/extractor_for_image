# Local PaddleOCR service

The Next.js app remains usable with Tesseract.js if this service is not installed.

Run from this directory in a Python 3.10/3.11 virtual environment:

```bash
pip install -r requirements.txt
python server.py
```

Service: http://127.0.0.1:8000

The first launch downloads PaddleOCR model weights. This starter pins PaddleOCR 2.x/PaddlePaddle 2.6.x. If your OS/Python combination does not have a compatible PaddlePaddle wheel, install the supported PaddlePaddle build using the official PaddlePaddle installation selector, then install PaddleOCR.

The default `lang="en"` model is not sufficient for every Devanagari/Marathi/Gujarati screenshot. Configure the correct multilingual recognition model supported by your PaddleOCR version and validate it on your own samples. Do not assume language coverage based only on the OCR package name.
