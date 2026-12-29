# PasteGuard image masker: reads the text of images and paints over words.
# Everything it needs is in the image, so it runs without network access.
FROM python:3.13-slim-trixie

RUN apt-get update -q \
    && apt-get install -y -q --no-install-recommends fonts-dejavu-core \
    && rm -r /var/lib/apt/lists

WORKDIR /srv
COPY requirements.txt ./
RUN pip install --no-cache-dir --no-deps -r requirements.txt && pip check
COPY image_masker ./image_masker

# ONNX Runtime reports its use to Microsoft otherwise.
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 ORT_DISABLE_TELEMETRY=1
EXPOSE 5004
USER 65532:65532
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5004/health')"]
CMD ["python", "-m", "image_masker.server"]
