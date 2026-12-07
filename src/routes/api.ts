/**
 * Generic masking API routes
 *
 * Provides standalone masking endpoints for clients that need to mask text
 * independently of the OpenAI/Anthropic proxy routes.
 */

import { type Context, Hono } from "hono";
import { z } from "zod";
import { getConfig, type SecretsDetectionConfig } from "../config";
import { logRequest, normalizeRequestSource } from "../logging/logger";
import { createPlaceholderContext, type PlaceholderContext } from "../masking/context";
import { getConversationStore } from "../masking/conversation-store";
import { PLACEHOLDER_DELIMITERS } from "../masking/placeholders";
import {
  filterAllowlistedEntities,
  findDenylistedEntities,
  getPIIDetector,
  mergeDenylistEntities,
  subtractPlaceholderOverlaps,
} from "../pii/detect";
import { mask as maskPII } from "../pii/mask";
import { detectSecrets } from "../secrets/detect";
import { maskSecrets } from "../secrets/mask";
import { createLogData } from "./utils";

// Request schema
const MaskRequestSchema = z.object({
  // Reject blank text without trimming it: clients align `masked` against the original input.
  text: z.string().refine((text) => text.trim().length > 0, "text is required"),
  startFrom: z.record(z.string(), z.number()).optional(),
  // Optional server-side conversation state: placeholder mapping and counters
  // persist across requests that reuse the same ID (see masking/conversation-store.ts).
  conversation_id: z.string().min(1).max(256).optional(),
  detect: z.array(z.enum(["pii", "secrets"])).optional(),
});

type MaskRequest = z.infer<typeof MaskRequestSchema>;

// Response types
interface MaskEntity {
  type: string;
  placeholder: string;
}

interface MaskResponse {
  masked: string;
  context: Record<string, string>;
  counters: Record<string, number>;
  entities: MaskEntity[];
}

/**
 * Extracts the entities that replaced text in the current request.
 *
 * `usedPlaceholders` holds every placeholder that replaced text during
 * masking: newly created ones and ones reused from an earlier request in the
 * same conversation (a reused placeholder doesn't raise its counter, so
 * counters alone can't list it). Building the list from `usedPlaceholders`
 * directly — instead of walking every number up to each counter — keeps a
 * large `startFrom` from turning this into a per-request scan of the counter
 * range. Types are ordered by their first appearance in the counters, then
 * by number.
 */
function extractEntities(context: PlaceholderContext, usedPlaceholders: Set<string>): MaskEntity[] {
  const typeOrder = new Map<string, number>();
  for (const type of Object.keys(context.counters)) {
    typeOrder.set(type, typeOrder.size);
  }

  const entities: { type: string; placeholder: string; order: number; number: number }[] = [];
  for (const placeholder of usedPlaceholders) {
    // Placeholder format is [[TYPE_N]] and TYPE may contain underscores
    // (e.g. [[EMAIL_ADDRESS_1]], [[API_KEY_SK_2]]), so split at the last one.
    const inner = placeholder.slice(
      PLACEHOLDER_DELIMITERS.start.length,
      -PLACEHOLDER_DELIMITERS.end.length,
    );
    const separator = inner.lastIndexOf("_");
    const type = inner.slice(0, separator);
    entities.push({
      type,
      placeholder,
      order: typeOrder.get(type) ?? Number.MAX_SAFE_INTEGER,
      number: Number(inner.slice(separator + 1)),
    });
  }

  entities.sort((a, b) => a.order - b.order || a.number - b.number);
  return entities.map(({ type, placeholder }) => ({ type, placeholder }));
}

/**
 * POST /api/mask
 *
 * Masks PII and secrets in text. Returns context for client-side unmasking.
 */
type DetectorProvider = () => Pick<ReturnType<typeof getPIIDetector>, "detectPII">;

async function maskHandler(c: Context, getDetector: DetectorProvider) {
  const startTime = Date.now();
  const config = getConfig();
  const userAgent = c.req.header("user-agent") || null;
  const source = normalizeRequestSource("api", c.req.header("x-pasteguard-source"));

  // Parse and validate request
  const body = await c.req.json().catch(() => null);
  const parseResult = MaskRequestSchema.safeParse(body);

  if (!parseResult.success) {
    return c.json(
      {
        error: {
          message: "Invalid request",
          type: "validation_error",
          details: parseResult.error.issues.map((e) => ({
            path: e.path.join("."),
            message: e.message,
          })),
        },
      },
      400,
    );
  }

  const request: MaskRequest = parseResult.data;
  const detectTypes = request.detect || ["pii", "secrets"];
  const detectPII = detectTypes.includes("pii");
  const detectSecretsFlag = detectTypes.includes("secrets");

  // Initialize context with optional startFrom counters
  let context = createPlaceholderContext();
  if (request.conversation_id && config.conversation_persistence.enabled) {
    // Reuse the conversation's existing context so values keep their
    // placeholder across requests. Masking mutates the context in place, so
    // the store (which owns the object) picks up the new state automatically.
    // When conversation persistence is disabled, conversation_id is ignored.
    context = getConversationStore().get(request.conversation_id);
  }
  if (request.startFrom) {
    for (const [type, count] of Object.entries(request.startFrom)) {
      // Only raise counters, never lower them: an existing conversation has
      // already assigned lower-numbered placeholders that must stay valid,
      // so a lower startFrom value is ignored.
      context.counters[type] = Math.max(context.counters[type] ?? 0, count);
    }
  }

  let maskedText = request.text;
  const allEntities: MaskEntity[] = [];
  // A placeholder can be reused across the secrets and PII steps; list each once.
  const listedPlaceholders = new Set<string>();
  const addEntities = (entities: MaskEntity[]) => {
    for (const entity of entities) {
      if (!listedPlaceholders.has(entity.placeholder)) {
        listedPlaceholders.add(entity.placeholder);
        allEntities.push(entity);
      }
    }
  };
  const piiEntityTypes: string[] = [];
  const secretTypes: string[] = [];
  let scanTimeMs = 0;

  // Secrets before PII (as in the provider routes): otherwise PII masks a connection string's "pass@host" as an email and the CONNECTION_STRING pattern can't match.
  if (detectSecretsFlag && config.secrets_detection.enabled) {
    try {
      // Create a config for detection (always use mask action for API)
      const secretsConfig: SecretsDetectionConfig = {
        enabled: true,
        action: "mask",
        entities: config.secrets_detection.entities,
        max_scan_chars: config.secrets_detection.max_scan_chars,
        log_detected_types: false,
        scan_roles: config.secrets_detection.scan_roles,
      };

      const secretsResult = detectSecrets(maskedText, secretsConfig);

      if (secretsResult.locations && secretsResult.locations.length > 0) {
        const secretsMaskResult = maskSecrets(maskedText, secretsResult.locations, context);
        maskedText = secretsMaskResult.masked;
        addEntities(extractEntities(secretsMaskResult.context, secretsMaskResult.usedPlaceholders));

        // Collect unique secret types for logging
        for (const match of secretsResult.matches) {
          if (!secretTypes.includes(match.type)) {
            secretTypes.push(match.type);
          }
        }
      }
    } catch (error) {
      // Log the error
      logRequest(
        createLogData({
          provider: "api",
          source,
          model: "mask",
          startTime,
          pii: {
            hasPII: piiEntityTypes.length > 0,
            entityTypes: piiEntityTypes,
            scanTimeMs,
          },
          statusCode: 503,
          errorMessage: error instanceof Error ? error.message : "Secrets detection failed",
        }),
        userAgent,
      );

      return c.json(
        {
          error: {
            message: "Secrets detection failed",
            type: "detection_error",
            details: [{ message: error instanceof Error ? error.message : "Unknown error" }],
          },
        },
        503,
      );
    }
  }

  // Detect and mask PII
  if (detectPII) {
    try {
      const piiStartTime = Date.now();
      const detector = getDetector();
      const piiEntities = config.pii_detection.enabled ? await detector.detectPII(maskedText) : [];
      scanTimeMs = Date.now() - piiStartTime;

      const uncoveredEntities = subtractPlaceholderOverlaps(
        maskedText,
        piiEntities,
        Object.keys(context.mapping),
      );
      const filteredEntities = filterAllowlistedEntities(
        maskedText,
        uncoveredEntities,
        config.masking.allowlist,
      );
      const entitiesToMask = mergeDenylistEntities(
        filteredEntities,
        findDenylistedEntities(maskedText, config.masking.denylist, Object.keys(context.mapping)),
      );

      const piiResult = maskPII(maskedText, entitiesToMask, context);
      maskedText = piiResult.masked;
      addEntities(extractEntities(piiResult.context, piiResult.usedPlaceholders));

      // Collect unique entity types for logging
      for (const entity of entitiesToMask) {
        if (!piiEntityTypes.includes(entity.entity_type)) {
          piiEntityTypes.push(entity.entity_type);
        }
      }
    } catch (error) {
      // Log the error
      logRequest(
        createLogData({
          provider: "api",
          source,
          model: "mask",
          startTime,
          pii: { hasPII: false, entityTypes: [], scanTimeMs: 0 },
          statusCode: 503,
          errorMessage: error instanceof Error ? error.message : "PII detection failed",
        }),
        userAgent,
      );

      return c.json(
        {
          error: {
            message: "PII detection failed",
            type: "detection_error",
            details: [{ message: error instanceof Error ? error.message : "Unknown error" }],
          },
        },
        503,
      );
    }
  }

  // Log successful request
  logRequest(
    createLogData({
      provider: "api",
      source,
      model: "mask",
      startTime,
      pii: {
        hasPII: piiEntityTypes.length > 0,
        entityTypes: piiEntityTypes,
        scanTimeMs,
      },
      secrets:
        secretTypes.length > 0 ? { detected: true, types: secretTypes, masked: true } : undefined,
      maskedContent: config.logging.log_masked_content ? maskedText : undefined,
      statusCode: 200,
    }),
    userAgent,
  );

  // Build response
  const response: MaskResponse = {
    masked: maskedText,
    context: context.mapping,
    counters: { ...context.counters },
    entities: allEntities,
  };

  return c.json(response);
}

export function createApiRoutes(getDetector: DetectorProvider = getPIIDetector): Hono {
  const routes = new Hono();
  routes.post("/mask", (c) => maskHandler(c, getDetector));
  return routes;
}

export const apiRoutes = createApiRoutes();
