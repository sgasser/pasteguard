import { type AllowlistPattern, type DenylistPattern, getConfig } from "../config";
import { HEALTH_CHECK_TIMEOUT_MS } from "../constants/timeouts";
import { overlaps, resolveConflicts } from "../masking/conflict-resolver";
import type { RequestExtractor, TextSpan } from "../masking/types";

export interface PIIEntity {
  entity_type: string;
  start: number;
  end: number;
  score: number;
}

// Denylist matches are exact (operator-configured), so they carry full confidence.
const DENYLIST_MATCH_SCORE = 1;

function findLiteralMatches(text: string, pattern: string, type: string): PIIEntity[] {
  const matches: PIIEntity[] = [];
  let index = text.indexOf(pattern);

  while (index !== -1) {
    matches.push({
      entity_type: type,
      start: index,
      end: index + pattern.length,
      score: DENYLIST_MATCH_SCORE,
    });
    index = text.indexOf(pattern, index + pattern.length);
  }

  return matches;
}

function findRegexMatches(text: string, pattern: string, type: string): PIIEntity[] {
  const regex = new RegExp(pattern, "g");
  const matches: PIIEntity[] = [];

  for (const match of text.matchAll(regex)) {
    if (match.index === undefined || match[0].length === 0) continue;
    matches.push({
      entity_type: type,
      start: match.index,
      end: match.index + match[0].length,
      score: DENYLIST_MATCH_SCORE,
    });
  }

  return matches;
}

function placeholderSpans(
  text: string,
  placeholders: readonly string[],
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const placeholder of placeholders) {
    let index = text.indexOf(placeholder);
    while (index !== -1) {
      spans.push({ start: index, end: index + placeholder.length });
      index = text.indexOf(placeholder, index + placeholder.length);
    }
  }
  return spans.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Remove placeholder-covered intervals from detector entities.
 *
 * Entity offsets stay relative to the original text. A partial overlap can
 * therefore produce both a left and a right fragment with the original type
 * and score.
 */
export function subtractPlaceholderOverlaps(
  text: string,
  entities: PIIEntity[],
  knownPlaceholders: readonly string[],
): PIIEntity[] {
  if (entities.length === 0 || knownPlaceholders.length === 0) return entities;

  const placeholders = placeholderSpans(text, knownPlaceholders);
  if (placeholders.length === 0) return entities;

  return entities.flatMap((entity) => {
    let fragments = [entity];

    for (const placeholder of placeholders) {
      fragments = fragments.flatMap((fragment) => {
        if (!overlaps(fragment, placeholder)) return [fragment];

        const uncovered: PIIEntity[] = [];
        if (fragment.start < placeholder.start) {
          uncovered.push({ ...fragment, end: placeholder.start });
        }
        if (placeholder.end < fragment.end) {
          uncovered.push({ ...fragment, start: placeholder.end });
        }
        return uncovered;
      });

      if (fragments.length === 0) break;
    }

    return fragments;
  });
}

export function findDenylistedEntities(
  text: string,
  denylist: DenylistPattern[],
  knownPlaceholders: readonly string[] = [],
): PIIEntity[] {
  if (denylist.length === 0 || !text) return [];

  const matches = denylist.flatMap(({ pattern, type, regex }) =>
    regex ? findRegexMatches(text, pattern, type) : findLiteralMatches(text, pattern, type),
  );
  return subtractPlaceholderOverlaps(text, matches, knownPlaceholders);
}

// Additive merge: a denylist match extends coverage but never shrinks an overlapping detector span; overlaps become their union and the detector type wins.
export function mergeDenylistEntities(detected: PIIEntity[], denylisted: PIIEntity[]): PIIEntity[] {
  if (denylisted.length === 0) return detected;

  const resolvedDetector = resolveConflicts(detected);
  const tagged = [
    ...resolvedDetector.map((e) => ({ e, forced: false })),
    ...denylisted.map((e) => ({ e, forced: true })),
  ].sort((a, b) => a.e.start - b.e.start);

  const result: { e: PIIEntity; forced: boolean }[] = [];
  for (const item of tagged) {
    const last = result[result.length - 1];
    if (last && overlaps(item.e, last.e)) {
      last.e = {
        entity_type: last.forced && !item.forced ? item.e.entity_type : last.e.entity_type,
        start: last.e.start,
        end: Math.max(last.e.end, item.e.end),
        score: Math.max(last.e.score, item.e.score),
      };
      last.forced = last.forced && item.forced;
    } else {
      result.push({ e: { ...item.e }, forced: item.forced });
    }
  }

  return result.map((r) => r.e);
}

export function filterAllowlistedEntities(
  text: string,
  entities: PIIEntity[],
  allowlist: AllowlistPattern[],
): PIIEntity[] {
  if (allowlist.length === 0) return entities;

  return entities.filter((entity) => {
    const detectedText = text.slice(entity.start, entity.end);
    return !allowlist.some(({ pattern, regex }) => {
      if (regex) {
        // Anchor to the whole entity so a partial match can't un-mask a larger detected span.
        return new RegExp(`^(?:${pattern})$`).test(detectedText);
      }
      return pattern.includes(detectedText) || detectedText.includes(pattern);
    });
  });
}

/** In JSON or a command a line break is written as "\\n", directly before the next word. */
const WORD = /(?:\\[nrt])?([\p{L}\p{M}\p{N}]+)/gu;
const WORD_START = /^[\p{L}\p{M}\p{N}]+/u;

/** A single word or a city can be an ordinary word elsewhere, so only full names and addresses count. */
function isDistinctive({ entity_type }: PIIEntity, value: string): boolean {
  if (!/\S\s+\S/.test(value)) return false;
  return entity_type === "PERSON" || (entity_type === "LOCATION" && /\d/.test(value));
}

/**
 * Adds the names and addresses that the detector found in an earlier text or elsewhere in the same
 * one. It recognizes them by the words around them and misses them in a table or a log. Earlier
 * texts stay as they are: they were sent before, and a change would break the prompt cache.
 */
function addKnownValues(texts: string[], spanEntities: PIIEntity[][]): PIIEntity[][] {
  // By first word, so that the time does not grow with the number of values.
  const known = new Map<string, Map<string, PIIEntity>>();

  return texts.map((text, i) => {
    for (const entity of spanEntities[i]) {
      const value = text.slice(entity.start, entity.end);
      const first = WORD_START.exec(value)?.[0];
      if (!first || !isDistinctive(entity, value)) continue;
      known.set(first, (known.get(first) ?? new Map()).set(value, entity));
    }
    if (known.size === 0) return spanEntities[i];

    const repeated: PIIEntity[] = [];
    for (const match of text.matchAll(WORD)) {
      const start = match.index + match[0].length - match[1].length;
      for (const [value, entity] of known.get(match[1]) ?? []) {
        const end = start + value.length;
        if (!text.startsWith(value, start) || WORD_START.test(text.slice(end, end + 2))) continue;
        repeated.push({ ...entity, start, end });
      }
    }
    return mergeDenylistEntities(spanEntities[i], repeated);
  });
}

// Texts of one request share the detector's timeout. These limits keep a group about as
// much work as one longer message.
const GROUP_MAX_TEXTS = 32;
const GROUP_MAX_CHARS = 8000;

/** Split texts into groups for one detector request each. A longer text gets its own. */
function groupTexts(texts: string[]): string[][] {
  const groups: string[][] = [];
  let chars = 0;
  for (const text of texts) {
    const group = groups[groups.length - 1];
    if (group && group.length < GROUP_MAX_TEXTS && chars + text.length <= GROUP_MAX_CHARS) {
      group.push(text);
      chars += text.length;
    } else {
      groups.push([text]);
      chars = text.length;
    }
  }
  return groups;
}

export interface PIIDetectionResult {
  hasPII: boolean;
  spanEntities: PIIEntity[][];
  allEntities: PIIEntity[];
  scanTimeMs: number;
}

export class PIIDetector {
  private detectorUrl: string;
  private detectorTimeoutMs: number;
  private scoreThreshold: number;
  private entityTypes: string[];
  private phoneRegions: string[];

  constructor() {
    const config = getConfig();
    this.detectorUrl = config.pii_detection.detector_url;
    this.detectorTimeoutMs = config.pii_detection.detector_timeout * 1000;
    this.scoreThreshold = config.pii_detection.score_threshold;
    this.entityTypes = config.pii_detection.entities;
    this.phoneRegions = config.pii_detection.phone_regions;
  }

  async detectPII(text: string): Promise<PIIEntity[]> {
    // The detector fails on half of an emoji; U+FFFD has the same length, so offsets still fit.
    const response = await this.post("/analyze", { text: text.toWellFormed() });
    return (await response.json()) as PIIEntity[];
  }

  /** Same result as detectPII for each text, in fewer detector requests. */
  async detectPIIMany(texts: string[]): Promise<PIIEntity[][]> {
    const results: PIIEntity[][] = [];
    for (const group of groupTexts(texts)) {
      results.push(...(await this.detectGroup(group)));
    }
    return results;
  }

  private async detectGroup(texts: string[]): Promise<PIIEntity[][]> {
    if (texts.length > 1) {
      const wellFormed = texts.map((text) => text.toWellFormed());
      const response = await this.post("/analyze/many", { texts: wellFormed }, [404]);
      if (response.ok) {
        const results = (await response.json()) as PIIEntity[][];
        // A missing answer would let a text through unmasked.
        if (!Array.isArray(results) || results.length !== texts.length) {
          throw new Error(`Detector API error: expected ${texts.length} results`);
        }
        return results;
      }
      // A detector of an older version or by someone else knows only /analyze.
      await response.body?.cancel();
    }

    const results: PIIEntity[][] = [];
    for (const text of texts) results.push(await this.detectPII(text));
    return results;
  }

  private async post(
    path: string,
    body: { text: string } | { texts: string[] },
    acceptedErrors: number[] = [],
  ): Promise<Response> {
    const request = {
      ...body,
      phone_regions: this.phoneRegions,
      entities: this.entityTypes,
      score_threshold: this.scoreThreshold,
    };

    try {
      const response = await fetch(`${this.detectorUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
        signal:
          this.detectorTimeoutMs > 0 ? AbortSignal.timeout(this.detectorTimeoutMs) : undefined,
      });

      if (!response.ok && !acceptedErrors.includes(response.status)) {
        const errorText = await response.text();
        throw new Error(
          `Detector API error: ${response.status} ${response.statusText} - ${errorText}`,
        );
      }

      return response;
    } catch (error) {
      if (error instanceof Error) {
        if (error.message.includes("fetch")) {
          throw new Error(
            `Failed to connect to the PII detector at ${this.detectorUrl}: ${error.message}`,
          );
        }
        throw error;
      }
      throw new Error(`Unknown error during PII detection: ${error}`);
    }
  }

  /**
   * Analyzes a request for PII using an extractor
   */
  async analyzeRequest<TRequest, TResponse>(
    request: TRequest,
    extractor: RequestExtractor<TRequest, TResponse>,
    knownPlaceholders: readonly string[] = [],
  ): Promise<PIIDetectionResult> {
    const startTime = Date.now();
    const config = getConfig();

    if (!config.pii_detection.enabled && config.masking.denylist.length === 0) {
      return {
        hasPII: false,
        spanEntities: [],
        allEntities: [],
        scanTimeMs: 0,
      };
    }

    // Extract all text spans from request
    const spans = extractor.extractTexts(request);

    // Detect PII for each span independently
    const scanRoles = new Set(config.pii_detection.scan_roles);
    // The denylist is a literal/regex pass and far cheaper than the detector, so it can
    // cover roles the detector skips. Unset = follow scan_roles (default behaviour).
    const denylistRoles = new Set(
      config.masking.denylist_scan_roles?.length
        ? config.masking.denylist_scan_roles
        : config.pii_detection.scan_roles,
    );
    const allowlist = config.masking.allowlist;
    const denylist = config.masking.denylist;

    const inRoles = (span: TextSpan, roles: Set<string>) =>
      span.alwaysScan || (!!span.role && roles.has(span.role));
    const detectorSpans = config.pii_detection.enabled
      ? spans.filter((span) => span.text && inRoles(span, scanRoles))
      : [];
    // Traces repeat the same names and attribute values in every span; ask the detector once per text.
    const texts = [...new Set(detectorSpans.map((span) => span.text))];
    const detected = await this.detectPIIMany(texts);
    const detectedByText = new Map(texts.map((text, i) => [text, detected[i]]));

    const foundEntities: PIIEntity[][] = [];
    for (const span of spans) {
      if (!span.text) {
        foundEntities.push([]);
        continue;
      }

      const inScanRoles = inRoles(span, scanRoles);
      const inDenylistRoles = inRoles(span, denylistRoles);

      if (!inScanRoles && !inDenylistRoles) {
        foundEntities.push([]);
        continue;
      }

      const denylistedEntities = inDenylistRoles
        ? findDenylistedEntities(span.text, denylist, knownPlaceholders)
        : [];
      const detectedEntities = (inScanRoles && detectedByText.get(span.text)) || [];
      const uncoveredEntities = subtractPlaceholderOverlaps(
        span.text,
        detectedEntities,
        knownPlaceholders,
      );
      const filteredEntities = filterAllowlistedEntities(span.text, uncoveredEntities, allowlist);
      foundEntities.push(mergeDenylistEntities(filteredEntities, denylistedEntities));
    }

    const scannedTexts = spans.map((span) => (inRoles(span, scanRoles) ? span.text : ""));
    const spanEntities = addKnownValues(scannedTexts, foundEntities);
    const allEntities = spanEntities.flat();

    return {
      hasPII: allEntities.length > 0,
      spanEntities,
      allEntities,
      scanTimeMs: Date.now() - startTime,
    };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.detectorUrl}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Wait for the detector to be ready (for docker-compose startup order)
   */
  async waitForReady(maxRetries = 30, delayMs = 1000): Promise<boolean> {
    for (let i = 1; i <= maxRetries; i++) {
      if (await this.healthCheck()) {
        return true;
      }
      if (i < maxRetries) {
        // Show initial message, then every 5 attempts
        if (i === 1) {
          process.stdout.write("[STARTUP] Waiting for the detector");
        } else if (i % 5 === 0) {
          process.stdout.write(".");
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    process.stdout.write("\n");
    return false;
  }
}

let detectorInstance: PIIDetector | null = null;

export function getPIIDetector(): PIIDetector {
  if (!detectorInstance) {
    detectorInstance = new PIIDetector();
  }
  return detectorInstance;
}
