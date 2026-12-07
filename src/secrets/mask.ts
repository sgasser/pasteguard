/**
 * Secrets masking
 */

import { resolveOverlaps } from "../masking/conflict-resolver";
import { incrementAndGenerate } from "../masking/context";
import { generateSecretPlaceholder } from "../masking/placeholders";
import { createMaskingContext, maskSpans, type PlaceholderContext } from "../masking/service";
import type { RequestExtractor, TextSpan } from "../masking/types";
import type { MessageSecretsResult, SecretLocation } from "./detect";

export {
  createMaskingContext as createSecretsMaskingContext,
  type PlaceholderContext,
} from "../masking/service";

/**
 * Result of masking operation
 */
export interface MaskResult {
  masked: string;
  context: PlaceholderContext;
  /**
   * Placeholders that replaced text in this operation, each once: newly
   * created ones and ones reused from an existing context.
   */
  usedPlaceholders: Set<string>;
}

/**
 * Generates a placeholder for a secret type
 */
function generatePlaceholder(secretType: string, context: PlaceholderContext): string {
  return incrementAndGenerate(secretType, context, generateSecretPlaceholder);
}

/**
 * Masks secrets in text, replacing them with placeholders
 */
export function maskSecrets(
  text: string,
  locations: SecretLocation[],
  context?: PlaceholderContext,
): MaskResult {
  const spans: TextSpan[] = [{ text, path: "text", messageIndex: 0, partIndex: 0 }];
  const perSpanData = [locations];

  const result = maskSpans(
    spans,
    perSpanData,
    (loc) => loc.type,
    generatePlaceholder,
    resolveOverlaps,
    context,
  );

  return {
    masked: result.maskedSpans[0]?.maskedText ?? text,
    context: result.context,
    usedPlaceholders: result.usedPlaceholders,
  };
}

/**
 * Result of masking a request
 */
export interface MaskRequestResult<TRequest> {
  /** The masked request */
  masked: TRequest;
  /** Masking context for unmasking response */
  context: PlaceholderContext;
}

/**
 * Masks secrets in a request using an extractor
 */
export function maskRequest<TRequest, TResponse>(
  request: TRequest,
  detection: MessageSecretsResult,
  extractor: RequestExtractor<TRequest, TResponse>,
): MaskRequestResult<TRequest> {
  const context = createMaskingContext();

  if (!detection.spanLocations) {
    return { masked: request, context };
  }

  // Extract text spans from request
  const spans = extractor.extractTexts(request);

  // Mask the spans
  const { maskedSpans } = maskSpans(
    spans,
    detection.spanLocations,
    (loc) => loc.type,
    generatePlaceholder,
    resolveOverlaps,
    context,
  );

  // Filter to only spans that were actually masked (have locations)
  const changedSpans = maskedSpans.filter((_, i) => {
    const locations = detection.spanLocations![i] || [];
    return locations.length > 0;
  });

  // Apply masked text back to request
  const masked = extractor.applyMasked(request, changedSpans);

  return { masked, context };
}
