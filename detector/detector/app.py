from __future__ import annotations

from bisect import bisect_left
from contextlib import asynccontextmanager

from fastapi import FastAPI
from pydantic import BaseModel

from .deterministic import detect_deterministic
from .entities import Span
from .merge import merge
from .semantic_backend import (
    backend_info,
    detect_semantic,
    detect_semantic_many,
    load_semantic_backend,
)


def _utf16_mapper(text: str):
    """Return a function mapping a Python codepoint offset to a UTF-16 code-unit
    offset. PasteGuard runs in JS and slices the returned offsets as UTF-16
    (`text.slice`), so an astral-plane character (emoji, rare CJK > U+FFFF)
    before a span would otherwise misalign the mask. Identity for all-BMP text.
    """
    astral = [i for i, c in enumerate(text) if ord(c) > 0xFFFF]
    if not astral:
        return lambda pos: pos
    return lambda pos: pos + bisect_left(astral, pos)


class AnalyzeOptions(BaseModel):
    phone_regions: list[str] | None = None
    entities: list[str] | None = None
    score_threshold: float = 0.0


class AnalyzeRequest(AnalyzeOptions):
    text: str


class AnalyzeManyRequest(AnalyzeOptions):
    texts: list[str]


class Entity(BaseModel):
    entity_type: str
    start: int
    end: int
    score: float


@asynccontextmanager
async def lifespan(_: FastAPI):
    # Load the selected backend before serving so /health == ready
    # (PasteGuard polls it).
    load_semantic_backend()
    yield


app = FastAPI(title="PasteGuard Detector", version="0.1.0", lifespan=lifespan)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", **backend_info()}


@app.post("/analyze", response_model=list[Entity])
def analyze(req: AnalyzeRequest) -> list[Entity]:
    return _entities(req.text, detect_semantic(req.text, req.score_threshold), req)


@app.post("/analyze/many", response_model=list[list[Entity]])
def analyze_many(req: AnalyzeManyRequest) -> list[list[Entity]]:
    """The answer of /analyze for each text. Faster than one request per text."""
    semantic = detect_semantic_many(req.texts, req.score_threshold)
    return [_entities(text, spans, req) for text, spans in zip(req.texts, semantic, strict=True)]


def _entities(text: str, semantic: list[Span], req: AnalyzeOptions) -> list[Entity]:
    deterministic = detect_deterministic(text, req.phone_regions, req.entities)
    spans = merge(deterministic, semantic, req.entities, 0.0)
    to_u16 = _utf16_mapper(text)
    return [
        Entity(
            entity_type=s.entity_type,
            start=to_u16(s.start),
            end=to_u16(s.end),
            score=round(s.score, 4),
        )
        for s in spans
    ]
