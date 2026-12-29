"""Writes other text over words of an image."""

from __future__ import annotations

import os
from functools import lru_cache

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .ocr import background_of, has_ink

_FONT = os.environ.get("IMAGE_MASKER_FONT", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
_SMALLEST_FONT = 6


@lru_cache(maxsize=64)
def _font(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(_FONT, size)


def paint(image: Image.Image, words: list[dict]) -> Image.Image:
    """Return a copy with each `box` covered and its `text` written there, in the same colors."""
    result = image.copy()
    draw = ImageDraw.Draw(result)
    pixels = np.asarray(image)
    for word in words:
        _paint_word(draw, pixels, word["box"], word["text"])
    return result


def _paint_word(draw: ImageDraw.ImageDraw, pixels: np.ndarray, box: list[int], text: str) -> None:
    left, top, right, bottom = box
    area = pixels[top:bottom, left:right]
    background = background_of(area)
    distance = np.abs(area.astype(int) - background).sum(axis=2)
    color = area[distance >= distance.max() * 0.8].mean(axis=0).astype(int)
    draw.rectangle((left, top, right - 1, bottom - 1), fill=tuple(background.tolist()))
    if not text:
        return

    # A longer text may use the empty space behind the word, almost up to what follows.
    size = round((bottom - top) * 0.72)
    start = left + int(has_ink(area, background).argmax())
    width = _font(size).getlength(text)
    ink = has_ink(pixels[top:bottom, right : int(start + width + size)], background)
    room = right + (int(ink.argmax()) if ink.any() else len(ink)) - start - size * 0.4
    if width > room:
        size = max(int(size * room / width), _SMALLEST_FONT)
    middle = (top + bottom) / 2
    draw.text((start, middle), text, font=_font(size), fill=tuple(color.tolist()), anchor="lm")
