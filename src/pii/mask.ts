import { resolveConflicts, type Span } from "../masking/conflict-resolver";
import { incrementAndGenerate } from "../masking/context";
import {
  generatePlaceholder as generatePlaceholderFromFormat,
  PII_PLACEHOLDER_FORMAT,
} from "../masking/placeholders";
import { type MaskSpansResult, maskSpans, type PlaceholderContext } from "../masking/service";
import type { RequestExtractor, TextSpan } from "../masking/types";
import type { PIIDetectionResult, PIIEntity } from "./detect";

export { createMaskingContext, type PlaceholderContext } from "../masking/service";

export interface MaskResult {
  masked: string;
  context: PlaceholderContext;
  /**
   * Placeholders that replaced text in this operation, each once: newly
   * created ones and ones reused from an existing context.
   */
  usedPlaceholders: Set<string>;
}

function generatePlaceholder(entityType: string, context: PlaceholderContext): string {
  return incrementAndGenerate(entityType, context, (type, count) =>
    generatePlaceholderFromFormat(PII_PLACEHOLDER_FORMAT, type, count),
  );
}

export function mask(
  text: string,
  entities: PIIEntity[],
  context?: PlaceholderContext,
): MaskResult {
  const spans: TextSpan[] = [{ text, path: "text", messageIndex: 0, partIndex: 0 }];
  const perSpanData = [entities];

  const result = maskSpans(
    spans,
    perSpanData,
    (e) => e.entity_type,
    generatePlaceholder,
    resolveConflicts,
    context,
  );

  return {
    masked: result.maskedSpans[0]?.maskedText ?? text,
    context: result.context,
    usedPlaceholders: result.usedPlaceholders,
  };
}

export interface MaskRequestResult<TRequest> {
  request: TRequest;
  context: PlaceholderContext;
}

export function maskRequest<TRequest, TResponse>(
  request: TRequest,
  detection: PIIDetectionResult,
  extractor: RequestExtractor<TRequest, TResponse>,
  existingContext?: PlaceholderContext,
): MaskRequestResult<TRequest> {
  const spans = extractor.extractTexts(request);
  const { maskedSpans, context } = maskSpansWithEntities(
    spans,
    detection.spanEntities,
    existingContext,
  );

  // Filter to only spans that were actually masked
  const changedSpans = maskedSpans.filter((_, i) => {
    const entities = detection.spanEntities[i] || [];
    return entities.length > 0;
  });

  const maskedRequest = extractor.applyMasked(request, changedSpans);
  return { request: maskedRequest, context };
}

function maskSpansWithEntities(
  spans: TextSpan[],
  spanEntities: PIIEntity[][],
  existingContext?: PlaceholderContext,
): MaskSpansResult {
  const hits = spanEntities.map((entities) =>
    resolveConflicts(entities).sort((a, b) => a.start - b.start),
  );
  const maskHits = (resolved: PIIEntity[][], context?: PlaceholderContext) =>
    maskSpans(
      spans,
      resolved,
      (e) => e.entity_type,
      generatePlaceholder,
      (entities) => entities,
      context,
    );

  // The first pass collects the known values, because the full value can stand in a later text.
  const detected = maskHits(hits, existingContext);
  if (!hits.some((entities, i) => entities.length > 0 && spans[i].isToolInput)) return detected;

  const { reverseMapping } = detected.context;
  const knownValues = indexByCharacterPair(Object.keys(reverseMapping));
  const knownInJson = spans.some((span) => span.isSerializedJson)
    ? indexByCharacterPair(addEscapedValues(reverseMapping))
    : knownValues;
  const extended = hits.map((entities, i) => {
    const { text, isToolInput, isSerializedJson } = spans[i];
    if (!isToolInput) return entities;
    return extendHits(text, entities, isSerializedJson ? knownInJson : knownValues);
  });
  const isExtended = extended.some((entities, i) => entities.some((hit, j) => hit !== hits[i][j]));
  return isExtended ? maskHits(extended, detected.context) : detected;
}

/** Lists the known values with JSON escapes and gives each one the placeholder of its value. */
function addEscapedValues(reverseMapping: PlaceholderContext["reverseMapping"]): string[] {
  return Object.entries(reverseMapping).flatMap(([value, placeholder]) => {
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped === value) return value;
    if (Object.hasOwn(reverseMapping, escaped)) return [];
    reverseMapping[escaped] = placeholder;
    return escaped;
  });
}

/** Extends each hit to the known value around it, so that no part of the value stays readable. */
function extendHits(text: string, hits: PIIEntity[], knownValues: KnownValueIndex): PIIEntity[] {
  const extended: PIIEntity[] = [];
  for (const hit of hits) {
    if (hit.end <= (extended.at(-1)?.end ?? 0)) continue;
    extended.push(extendHit(text, hit, knownValues));
  }
  return extended;
}

function extendHit(text: string, hit: PIIEntity, knownValues: KnownValueIndex): PIIEntity {
  let longest = hit;
  for (const edge of [hit.start, hit.end]) {
    for (const { start, end } of findValuesAcross(text, edge, knownValues)) {
      const containsHit = start <= hit.start && end >= hit.end;
      if (containsHit && end - start > longest.end - longest.start)
        longest = { ...hit, start, end };
    }
  }
  if (longest === hit) return hit;

  // A value that is cut here would no longer be found by the later search in tool calls.
  const cutsValue = [longest.start, longest.end].some(
    (edge) => findValuesAcross(text, edge, knownValues).length > 0,
  );
  return cutsValue ? hit : longest;
}

type KnownValueIndex = Map<string, { value: string; offset: number }[]>;

function indexByCharacterPair(values: string[]): KnownValueIndex {
  const index: KnownValueIndex = new Map();
  for (const value of values) {
    for (let offset = 1; offset < value.length; offset++) {
      const pair = value.slice(offset - 1, offset + 1);
      const entries = index.get(pair);
      if (entries) entries.push({ value, offset });
      else index.set(pair, [{ value, offset }]);
    }
  }
  return index;
}

/** Finds the known values that begin before the edge and end after it. */
function findValuesAcross(text: string, edge: number, knownValues: KnownValueIndex): Span[] {
  const spans: Span[] = [];
  for (const { value, offset } of knownValues.get(text.slice(edge - 1, edge + 1)) ?? []) {
    const start = edge - offset;
    if (start >= 0 && text.startsWith(value, start)) {
      spans.push({ start, end: start + value.length });
    }
  }
  return spans;
}
