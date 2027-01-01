"""Reads the text of an image: words with their place in the picture."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass

import numpy as np
from rapidocr import RapidOCR

_THREADS = int(os.environ.get("IMAGE_MASKER_THREADS", "4"))

# Nothing is dropped for being uncertain, and large screenshots are read in full size.
_reader = RapidOCR(
    params={
        "Global.log_level": "error",
        "Global.use_cls": False,
        "Global.text_score": 0.0,
        "Global.max_side_len": 100_000,
        "Global.return_word_box": True,
        "Global.return_single_char_box": True,
        "Det.max_candidates": 100_000,
        "EngineConfig.onnxruntime.intra_op_num_threads": _THREADS,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    }
)

# Small text with little contrast, such as a label in a dark diagram, is found only when the picture
# is enlarged. The memory for it grows with the size, so the limit is the size of a 4K screen.
_ENLARGE = 2
_MOST_PIXELS = 3840 * 2160
_SHORTEST_SIDE = 736  # RapidOCR enlarges smaller pictures to this

# Three or more groups, such as an IP or hardware address. The reader mixes up characters in them
# that look alike, and the detector knows exact spellings only.
_ADDRESS_RE = re.compile(r"[\w|]+(?:[.,:-][\w|]+){2,}")
_NOT_IN_ADDRESS_RE = re.compile(r"[^0-9a-fA-F.,:\-OoQlIi|SsZz]")
_AS_DIGITS = str.maketrans("OoQlIi|SsZz", "00011115522")
# A word of capitals with a zero, such as PASSW0RD, which was an O.
_CAPITALS_RE = re.compile(r"(?<![A-Za-z0-9])(?=(?:[0_]*[A-Z]){3})[A-Z_0]+(?![A-Za-z0-9])")


@dataclass
class Word:
    text: str
    left: int
    top: int
    right: int
    bottom: int


def read_text(pixels: np.ndarray) -> tuple[str, list[dict]]:
    """Return the text of an RGB image and its words.

    Each word has its `start` and `end` in the text, and its `box` in the image.

    Cells of a table are on lines of their own, because the detector misses a name in the middle
    of a row of values.
    """
    text, words = "", []
    for row in _read_rows(pixels):
        previous = None
        for word in row:
            if previous is not None:
                is_next_cell = word.left - previous.right > 0.7 * (previous.bottom - previous.top)
                text += "\n" if is_next_cell else " "
            shown = _correct(word.text)
            box = [word.left, word.top, word.right, word.bottom]
            words.append({"start": len(text), "end": len(text) + len(shown), "box": box})
            text += shown
            previous = word
        text += "\n"
    return text, words


def _correct(word: str) -> str:
    # Offsets are counted in UTF-16 by the proxy. Without rare characters that is the same as here.
    word = re.sub(r"[^\u0000-\uffff]", "?", word)
    word = _CAPITALS_RE.sub(lambda match: match[0].replace("0", "O"), word)
    return _ADDRESS_RE.sub(lambda match: _correct_address(match[0]), word)


def _correct_address(text: str) -> str:
    if sum(c.isdigit() for c in text) < 3 or _NOT_IN_ADDRESS_RE.search(text):
        return text
    text = text.translate(_AS_DIGITS)
    return text if ":" in text else text.replace(",", ".")


def background_of(area: np.ndarray) -> np.ndarray:
    colors, counts = np.unique(area.reshape(-1, 3), axis=0, return_counts=True)
    return colors[counts.argmax()].astype(int)


def has_ink(area: np.ndarray, background: np.ndarray) -> np.ndarray:
    """For each column, whether something is drawn in it."""
    return (np.abs(area.astype(int) - background).sum(axis=2) > 60).any(axis=0)


def _read_rows(pixels: np.ndarray) -> list[list[Word]]:
    """Rows from top to bottom, the words of a row from left to right."""
    # For finding text only: the lines are cut out of the picture as it is.
    _reader._load_det_model().limit_side_len = _side_to_find_text(*pixels.shape[:2])
    found = _reader(pixels[:, :, ::-1])
    if not found.txts:
        return []
    lines = zip(found.boxes, found.txts, found.word_results, strict=True)
    pieces = [words for line in lines if (words := _words_of(pixels, *line))]

    rows: list[list[Word]] = []
    for piece in sorted(pieces, key=lambda words: words[0].top + words[0].bottom):
        if rows and _is_same_row(rows[-1][0], piece[0]):
            rows[-1].extend(piece)
        else:
            rows.append(list(piece))
    return [sorted(row, key=lambda word: word.left) for row in rows]


def _side_to_find_text(height: int, width: int) -> int:
    """To what length the shorter side is enlarged before text is looked for."""
    factor = min(_ENLARGE, max(1, (_MOST_PIXELS / (height * width)) ** 0.5))
    return max(_SHORTEST_SIDE, round(min(height, width) * factor))


def _is_same_row(a: Word, b: Word) -> bool:
    return a.top < (b.top + b.bottom) / 2 < a.bottom and b.top < (a.top + a.bottom) / 2 < b.bottom


def _words_of(pixels: np.ndarray, box: np.ndarray, text: str, characters: list) -> list[Word]:
    """Divide a line into words. The reader gives the place of each character, but not exactly."""
    left, top = (max(int(v), 0) for v in box.min(axis=0))
    right, bottom = (int(np.ceil(v)) for v in box.max(axis=0))
    height = bottom - top
    is_level = abs(box[0][1] - box[1][1]) < height / 2 and right - left > height / 2
    # A turned line is handled as one piece.
    if not is_level or len(characters) != sum(not c.isspace() for c in text):
        whole = " ".join(text.split())
        return [Word(whole, left, top, right, bottom)] if whole else []

    middles = [(corners[0][0] + corners[1][0]) / 2 for _, _, corners in characters]
    width = float(np.median(np.diff(middles))) if len(middles) > 1 else height / 2
    area = pixels[top:bottom, left:right]
    ink = has_ink(area, background_of(area))
    words: list[Word] = []
    at = 0
    for part in text.split():
        end = at + len(part)
        start = words[-1].right if words else left
        stop = right
        if end < len(middles):
            stop = left + _gap_near(ink, (middles[end - 1] + middles[end]) / 2 - left, width)
        words.append(Word(part, start, top, max(stop, start + 1), bottom))
        at = end
    return words


def _gap_near(ink: np.ndarray, x: float, reach: float) -> int:
    """The middle of the widest empty space around x."""
    first, last = max(int(x - reach), 0), min(int(x + reach) + 1, len(ink))
    best, start = (0, int(x)), None
    for column in range(first, last + 1):
        if column < last and not ink[column]:
            start = column if start is None else start
        elif start is not None:
            best = max(best, (column - start, (start + column) // 2))
            start = None
    return best[1]
