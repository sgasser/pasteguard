"""HTTP service for PasteGuard: POST /read, POST /paint and GET /health.

Never logs what is in an image.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import signal
import sys
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from PIL import Image, ImageOps

from .ocr import read_text
from .paint import paint

_PORT = int(os.environ.get("PORT", "5004"))
# Agents send every image again with each turn, and reading one takes seconds.
_CACHE_BYTES = int(os.environ.get("IMAGE_MASKER_CACHE_MB", "256")) * 1024**2


class UnreadableImage(Exception):
    """Not a picture, damaged or far too large: trying again does not help."""


class Cache:
    """Answers by request, least recently used first. In memory only."""

    def __init__(self, limit: int):
        self._limit, self._size = limit, 0
        self._answers: OrderedDict[bytes, bytes] = OrderedDict()

    def get(self, key: bytes) -> bytes | None:
        answer = self._answers.get(key)
        if answer is not None:
            self._answers.move_to_end(key)
        return answer

    def set(self, key: bytes, answer: bytes) -> None:
        self._answers[key] = answer
        self._size += len(answer)
        while self._size > self._limit:
            self._size -= len(self._answers.popitem(last=False)[1])


_cache = Cache(_CACHE_BYTES)
# One image at a time: reading uses all threads it may use.
_turn = threading.Lock()


def load(encoded: str) -> tuple[Image.Image, bool]:
    """Return the picture as it is shown, and whether it was a JPEG.

    Metadata and hidden colors are gone.
    """
    try:
        source = Image.open(io.BytesIO(base64.b64decode(encoded, validate=True)))
        is_jpeg = source.format == "JPEG"
        picture = ImageOps.exif_transpose(source).convert("RGBA")
    except (OSError, ValueError, SyntaxError, TypeError, Image.DecompressionBombError) as error:
        raise UnreadableImage from error
    flat = Image.new("RGB", picture.size, "white")
    flat.paste(picture, mask=picture.getchannel("A"))
    return flat, is_jpeg


def _read(request: dict) -> dict:
    picture, _ = load(request["image"])
    text, words = read_text(np.asarray(picture))
    return {"text": text, "words": words}


def _paint(request: dict) -> dict:
    picture, is_jpeg = load(request["image"])
    data = io.BytesIO()
    result = paint(picture, request["words"])
    result.save(data, "JPEG", quality=92) if is_jpeg else result.save(data, "PNG")
    return {
        "image": base64.b64encode(data.getvalue()).decode(),
        "media_type": "image/jpeg" if is_jpeg else "image/png",
    }


_ACTIONS = {"/read": _read, "/paint": _paint}


def answer_for(path: str, body: bytes) -> bytes:
    key = hashlib.sha256(path.encode() + body).digest()
    with _turn:
        answer = _cache.get(key)
        if answer is None:
            answer = json.dumps(_ACTIONS[path](json.loads(body))).encode()
            _cache.set(key, answer)
        return answer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/health":
            self._reply(200, b'{"status":"ok"}')
        else:
            self._reply(404, b"{}")

    def do_POST(self) -> None:
        if self.path not in _ACTIONS:
            return self._reply(404, b"{}")
        try:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            answer = answer_for(self.path, body)
        except UnreadableImage:
            return self._reply(422, b'{"error":"not a readable image"}')
        except Exception as error:
            print(f"{self.path} failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return self._reply(500, b'{"error":"image could not be processed"}')
        self._reply(200, answer)

    def _reply(self, status: int, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass


if __name__ == "__main__":
    # As the first process of a container, Python ignores the signal to stop otherwise.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print(f"Image masker ready on port {_PORT}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", _PORT), Handler).serve_forever()
