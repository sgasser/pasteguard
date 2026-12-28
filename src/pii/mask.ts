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
  const result = maskSpansWithEntities(spans, [entities], context);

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
  const maskResolved = (entities: PIIEntity[][], context?: PlaceholderContext) =>
    maskSpans(
      spans,
      entities,
      (e) => e.entity_type,
      generatePlaceholder,
      (resolved) => resolved,
      context,
    );

  const hits = spanEntities.map((entities) =>
    resolveConflicts(entities).sort((a, b) => a.start - b.start),
  );
  // The first pass collects the known values, because the full value can stand in a later text.
  const detected = maskResolved(hits, existingContext);
  const extended = extendToKnownValues(spans, hits, detected.context);
  return extended ? maskResolved(extended, detected.context) : detected;
}

/** Extends each hit over the known values that reach past it, or returns undefined when none does. */
function extendToKnownValues(
  spans: TextSpan[],
  spanHits: PIIEntity[][],
  context: PlaceholderContext,
): PIIEntity[][] | undefined {
  if (spanHits.every((hits) => hits.length === 0)) return undefined;

  const knownValues = indexByCharacterPair(Object.keys(context.reverseMapping));
  let changed = false;
  const extended = spanHits.map((hits, i) => {
    const result: PIIEntity[] = [];
    for (const hit of hits) {
      // Hits that touch the same known values extend to the same span.
      if (hit.start < (result.at(-1)?.end ?? 0)) continue;
      const { start, end } = extendSpan(spans[i].text, hit, knownValues);
      if (start !== hit.start || end !== hit.end) changed = true;
      result.push({ ...hit, start, end });
    }
    return result;
  });
  return changed ? extended : undefined;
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

/** A known value that reaches past a span crosses one of its edges, so only the edges are looked up. */
function extendSpan(text: string, span: Span, knownValues: KnownValueIndex): Span {
  let { start, end } = span;
  const edges = [start, end];
  for (const edge of edges) {
    for (const { value, offset } of knownValues.get(text.slice(edge - 1, edge + 1)) ?? []) {
      const valueStart = edge - offset;
      const valueEnd = valueStart + value.length;
      const reachesPast = valueStart < start || valueEnd > end;
      if (!reachesPast || valueStart < 0 || !text.startsWith(value, valueStart)) continue;
      start = Math.min(start, valueStart);
      end = Math.max(end, valueEnd);
      // The new edges can in turn cross other known values.
      edges.push(start, end);
    }
  }
  return { start, end };
}
