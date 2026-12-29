"""Fuzzy layer: multilingual GLiNER NER for person, location, and address
(addresses are emitted as LOCATION).

Each label has its own confidence floor (PER_LABEL_FLOOR). The request
`score_threshold` only raises the tunable labels (person, location, address).
"""

from __future__ import annotations

import os
import threading
from collections import OrderedDict
from collections.abc import Iterable
from functools import lru_cache
from math import isfinite
from typing import Any

from .entities import LOCATION, PERSON, Span

# Size of the LRU cache, in units of WINDOW_SIZE input to the model
MODEL_INFERENCE_CACHE_SIZE = 4096

DEFAULT_MODEL = "urchade/gliner_multi_pii-v1"


def _env(name: str, legacy_name: str | None = None) -> tuple[str | None, str]:
    value = os.environ.get(name)
    if value is not None:
        return value, name
    if legacy_name is not None:
        legacy_value = os.environ.get(legacy_name)
        if legacy_value is not None:
            return legacy_value, legacy_name
    return None, name


def _floor(label: str, default: float) -> float:
    name = f"GLINER_FLOOR_{label.upper()}"
    value, source_name = _env(name, f"DETECTOR_FLOOR_{label.upper()}")
    if value is None:
        return default
    try:
        parsed = float(value)
    except ValueError:
        raise ValueError(f"{source_name} must be a number between 0 and 1; got {value!r}") from None
    if not isfinite(parsed) or not 0.0 <= parsed <= 1.0:
        raise ValueError(f"{source_name} must be a number between 0 and 1; got {value!r}")
    return parsed


def _max_tokens(default: int = 384) -> int:
    name = "GLINER_MAX_TOKENS"
    value, source_name = _env(name, "DETECTOR_MAX_TOKENS")
    if value is None:
        return default
    try:
        parsed = int(value)
    except ValueError:
        raise ValueError(
            f"{source_name} must be an integer of at least 64; got {value!r}"
        ) from None
    if parsed < 64:
        raise ValueError(f"{source_name} must be an integer of at least 64; got {value!r}")
    return parsed


# Per-label confidence floors (calibrated against the accuracy benchmark;
# overridable via env, e.g. GLINER_FLOOR_LOCATION=0.6).
PER_LABEL_FLOOR = {
    "person": _floor("person", 0.99),
    "location": _floor("location", 0.80),
    # A dedicated "address" label recovers full street addresses that a bare
    # "location" reading misses; emitted as LOCATION (see _LABEL_TO_TYPE).
    "address": _floor("address", 0.80),
}
# Labels the request `score_threshold` may raise (high-volume, deployment-tunable).
_TUNABLE = {"person", "location", "address"}

_LABELS = list(PER_LABEL_FLOOR)
_LABEL_TO_TYPE = {
    "person": PERSON,
    "location": LOCATION,
    # Street addresses are a kind of location for masking purposes; emit them as
    # LOCATION so the response entity set stays the Presidio drop-in set.
    "address": LOCATION,
}
# Capture candidates below every floor so per-label filtering has them.
_PREDICT_FLOOR = min(PER_LABEL_FLOOR.values()) - 0.1

# GLiNER drops text past its word-token limit, so long text is split into overlapping windows.
_MAX_TOKENS = _max_tokens()
_WINDOW = max(64, _MAX_TOKENS - 64)  # headroom under the hard limit
# The model's time and memory grow with the square of the length in its own, smaller tokens. A key
# in one line has thousands of those in a few words, so long words count by their characters.
_CHARS_PER_TOKEN = 8
_WINDOW_CHARS = _WINDOW * _CHARS_PER_TOKEN
# Limits of one batch in detect_gliner_many.
_BATCH_SIZE = 8
_BATCH_TOKENS = 512
_OVERLAP = 64  # >= longest expected entity, so boundary-straddling spans survive


@lru_cache(maxsize=1)
def _splitter():
    from gliner.data_processing.tokenizer import WhitespaceTokenSplitter

    return WhitespaceTokenSplitter()


def _length(text: str) -> int:
    """Length of a text for the model: its word-tokens, or more if the words are long."""
    return max(sum(1 for _ in _splitter()(text)), len(text) // _CHARS_PER_TOKEN)


def _windows(text: str):
    """Yield (char_offset, subtext) windows. One window for short text; for long
    text, overlapping windows of <= _WINDOW word-tokens and <= _WINDOW_CHARS characters."""
    if _length(text) <= _MAX_TOKENS:
        yield 0, text
        return
    toks = [
        (cut, min(cut + _WINDOW_CHARS, end))
        for _, start, end in _splitter()(text)
        for cut in range(start, end, _WINDOW_CHARS)
    ]
    i = 0
    while i < len(toks):
        cstart = toks[i][0]
        j = i + 1
        while j < min(i + _WINDOW, len(toks)) and toks[j][1] - cstart <= _WINDOW_CHARS:
            j += 1
        yield cstart, text[cstart : toks[j - 1][1]]
        if j == len(toks):
            break
        # A window of few long words overlaps less, or it would hardly move on.
        i = j - min(_OVERLAP, (j - i) // 4)


# GLiNER ships no type stubs, so the loaded model is untyped (Any).
_model: Any = None
_loaded_model_name: str | None = None
_lock = threading.Lock()
# Torch inference is not guaranteed thread-safe; serialize concurrent /analyze calls.
_infer_lock = threading.Lock()


def load_model(model_name: str = DEFAULT_MODEL) -> None:
    """Load the selected GLiNER model once."""
    global _loaded_model_name, _model
    if _model is not None:
        if _loaded_model_name != model_name:
            loaded = _loaded_model_name or "an unknown checkpoint"
            raise RuntimeError(
                f"GLiNER is already loaded with {loaded!r}; cannot load {model_name!r}"
            )
        return
    with _lock:
        if _model is not None:
            if _loaded_model_name != model_name:
                loaded = _loaded_model_name or "an unknown checkpoint"
                raise RuntimeError(
                    f"GLiNER is already loaded with {loaded!r}; cannot load {model_name!r}"
                )
            return
        from gliner import GLiNER

        _model = GLiNER.from_pretrained(model_name)
        _loaded_model_name = model_name


# Least recently used first. Read and written only while _infer_lock is held.
_window_cache: OrderedDict[str, list[Any]] = OrderedDict()


def _cached(window: str) -> list[Any] | None:
    entities = _window_cache.get(window)
    if entities is not None:
        _window_cache.move_to_end(window)
    return entities


def _remember(window: str, entities: list[Any]) -> None:
    _window_cache[window] = entities
    if len(_window_cache) > MODEL_INFERENCE_CACHE_SIZE:
        _window_cache.popitem(last=False)


def _predict_window(text: str) -> list[Any]:
    entities = _cached(text)
    if entities is None:
        entities = _model.predict_entities(text, _LABELS, threshold=max(0.0, _PREDICT_FLOOR))
        _remember(text, entities)
    return entities


def detect_gliner(text: str, score_threshold: float = 0.0) -> list[Span]:
    if not text:
        return []
    if _model is None:
        raise RuntimeError("GLiNER model not loaded; load_semantic_backend() selects and loads it")
    with _infer_lock:
        predictions = [(offset, _predict_window(sub)) for offset, sub in _windows(text)]
    return _to_spans(text, predictions, score_threshold)


def _batches(texts: list[str]) -> list[list[int]]:
    """Group texts of similar length. A batch is padded to its longest text, so
    mixing a long one with short ones would cost more than it saves."""
    lengths = [_length(text) for text in texts]
    batches: list[list[int]] = []
    for index in sorted(range(len(texts)), key=lengths.__getitem__):
        fits = batches and lengths[index] * (len(batches[-1]) + 1) <= _BATCH_TOKENS
        if fits and len(batches[-1]) < _BATCH_SIZE:
            batches[-1].append(index)
        else:
            batches.append([index])
    return batches


def detect_gliner_many(texts: list[str], score_threshold: float = 0.0) -> list[list[Span]]:
    """Same result as detect_gliner for each text, in fewer passes of the model."""
    if _model is None:
        raise RuntimeError("GLiNER model not loaded; load_semantic_backend() selects and loads it")
    windows = [list(_windows(text)) if text else [] for text in texts]
    unique = dict.fromkeys(sub for found in windows for _, sub in found)
    with _infer_lock:
        known = {sub: entities for sub in unique if (entities := _cached(sub)) is not None}
    missing = [sub for sub in unique if sub not in known]
    for batch in _batches(missing):
        subs = [missing[i] for i in batch]
        # Released between batches, so a short request does not wait for a long one.
        with _infer_lock:
            answers = _model.inference(
                subs,
                _LABELS,
                threshold=max(0.0, _PREDICT_FLOOR),
                batch_size=len(subs),
            )
            for sub, entities in zip(subs, answers, strict=True):
                _remember(sub, entities)
                known[sub] = entities
    return [
        _to_spans(text, [(offset, known[sub]) for offset, sub in found], score_threshold)
        for text, found in zip(texts, windows, strict=True)
    ]


def _to_spans(
    text: str, predictions: Iterable[tuple[int, list[Any]]], score_threshold: float
) -> list[Span]:
    n = len(text)
    # Shift spans back to absolute offsets, dedupe overlaps (same span+label)
    # keeping the max score.
    best: dict[tuple[int, int, str], float] = {}
    for offset, entities in predictions:
        for ent in entities:
            key = (offset + int(ent["start"]), offset + int(ent["end"]), ent["label"])
            score = float(ent["score"])
            if score > best.get(key, -1.0):
                best[key] = score

    out: list[Span] = []
    for (start, end, label), score in best.items():
        # label is always one of _LABELS (== _LABEL_TO_TYPE keys), so a direct
        # lookup is safe.
        etype = _LABEL_TO_TYPE[label]
        floor = PER_LABEL_FLOOR[label]
        if label in _TUNABLE:
            floor = max(floor, score_threshold)
        if score < floor:
            continue
        # Drop out-of-bounds spans from tokenization bugs (would mask wrong text).
        if not 0 <= start < end <= n:
            continue
        out.append(Span(etype, start, end, score))
    return out
