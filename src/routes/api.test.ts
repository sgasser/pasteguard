import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { getLogger, Logger, normalizeRequestSource } from "../logging/logger";
import { getConversationStore } from "../masking/conversation-store";
import type { PIIEntity } from "../pii/detect";

const mockDetectPII = mock<(text: string) => Promise<PIIEntity[]>>(() => Promise.resolve([]));

// Mock the logger to avoid database operations
mock.module("../logging/logger", () => ({
  getLogger,
  Logger,
  logRequest: mock(() => {}),
  normalizeRequestSource,
}));

// Enable every secret type so the ordering test doesn't depend on the ambient config.
const realConfig = await import("../config");
const baseConfig = realConfig.getConfig();
const testConfig = {
  ...baseConfig,
  // Pin detection on so the detector mock is consumed regardless of config.yaml.
  pii_detection: { ...baseConfig.pii_detection, enabled: true },
  secrets_detection: {
    ...baseConfig.secrets_detection,
    enabled: true,
    entities: [
      "OPENSSH_PRIVATE_KEY",
      "PEM_PRIVATE_KEY",
      "API_KEY_SK",
      "API_KEY_AWS",
      "API_KEY_GITHUB",
      "JWT_TOKEN",
      "BEARER_TOKEN",
      "ENV_PASSWORD",
      "ENV_SECRET",
      "CONNECTION_STRING",
    ],
  },
};
mock.module("../config", () => ({ ...realConfig, getConfig: () => testConfig }));

// Import after mocks are set up
const { createApiRoutes } = await import("./api");

const app = new Hono();
app.route(
  "/api",
  createApiRoutes(() => ({ detectPII: mockDetectPII })),
);

describe("POST /api/mask", () => {
  test("reports field paths for invalid masking options", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Hello",
        startFrom: { PERSON: "invalid" },
        detect: ["invalid"],
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: { type: string; details: { path: string; message: string }[] };
    };
    expect(body.error.type).toBe("validation_error");
    expect(body.error.details).toEqual([
      { path: "startFrom.PERSON", message: expect.any(String) },
      { path: "detect.0", message: expect.any(String) },
    ]);
  });

  test("returns 400 for missing text", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("validation_error");
  });

  test("returns 400 for empty text", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("validation_error");
  });

  test("returns 400 for whitespace-only text", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("validation_error");
  });

  test("returns masked text with no PII detected", async () => {
    mockDetectPII.mockResolvedValueOnce([]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello world" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      context: Record<string, string>;
      entities: unknown[];
    };
    expect(body.masked).toBe("Hello world");
    expect(body.context).toEqual({});
    expect(body.entities).toEqual([]);
  });

  test("preserves leading and trailing whitespace in masked text", async () => {
    const text = "  John Smith lives in Berlin\n\n";
    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 2, end: 12, score: 0.9 }]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    expect(res.status).toBe(200);
    expect(mockDetectPII).toHaveBeenLastCalledWith(text);
    const body = (await res.json()) as { masked: string; context: Record<string, string> };
    expect(body.masked).toBe("  [[PERSON_1]] lives in Berlin\n\n");
    expect(body.context["[[PERSON_1]]"]).toBe("John Smith");
  });

  test("masks PII entities", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.9 },
    ]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Email john@example.com here" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      context: Record<string, string>;
      counters: Record<string, number>;
      entities: { type: string; placeholder: string }[];
    };
    expect(body.masked).toBe("Email [[EMAIL_ADDRESS_1]] here");
    expect(body.context["[[EMAIL_ADDRESS_1]]"]).toBe("john@example.com");
    expect(body.counters.EMAIL_ADDRESS).toBe(1);
    expect(body.entities).toHaveLength(1);
    expect(body.entities[0].type).toBe("EMAIL_ADDRESS");
  });

  test("masks configured denylist patterns", async () => {
    const previousDenylist = testConfig.masking.denylist;
    testConfig.masking.denylist = [
      { pattern: "ProjectX", type: "PROJECT_NAME", regex: false },
      { pattern: "CUST-\\d{6}", type: "CUSTOMER_ID", regex: true },
    ];
    mockDetectPII.mockResolvedValueOnce([]);

    try {
      const res = await app.request("/api/mask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "ProjectX customer CUST-123456" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        masked: string;
        context: Record<string, string>;
        entities: { type: string; placeholder: string }[];
      };
      expect(body.masked).toBe("[[PROJECT_NAME_1]] customer [[CUSTOMER_ID_1]]");
      expect(body.context["[[PROJECT_NAME_1]]"]).toBe("ProjectX");
      expect(body.context["[[CUSTOMER_ID_1]]"]).toBe("CUST-123456");
      expect(body.entities).toEqual([
        { type: "PROJECT_NAME", placeholder: "[[PROJECT_NAME_1]]" },
        { type: "CUSTOMER_ID", placeholder: "[[CUSTOMER_ID_1]]" },
      ]);
    } finally {
      testConfig.masking.denylist = previousDenylist;
    }
  });

  test("denylist match inside a detected entity does not leak the rest of it", async () => {
    const previousDenylist = testConfig.masking.denylist;
    testConfig.masking.denylist = [{ pattern: "ProjectX", type: "PROJECT_NAME", regex: false }];
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 6, end: 23, score: 0.95 },
    ]);

    try {
      const res = await app.request("/api/mask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Email ProjectX@corp.com" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        masked: string;
        context: Record<string, string>;
        entities: { type: string; placeholder: string }[];
      };
      expect(body.masked).toBe("Email [[EMAIL_ADDRESS_1]]");
      expect(body.context["[[EMAIL_ADDRESS_1]]"]).toBe("ProjectX@corp.com");
      expect(body.entities).toEqual([
        { type: "EMAIL_ADDRESS", placeholder: "[[EMAIL_ADDRESS_1]]" },
      ]);
    } finally {
      testConfig.masking.denylist = previousDenylist;
    }
  });

  test("respects startFrom counters", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 0, end: 16, score: 0.9 },
    ]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "jane@example.com",
        startFrom: { EMAIL_ADDRESS: 5 },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      counters: Record<string, number>;
    };
    expect(body.masked).toBe("[[EMAIL_ADDRESS_6]]");
    expect(body.counters.EMAIL_ADDRESS).toBe(6);
  });

  test("a large startFrom does not slow down the request", async () => {
    mockDetectPII.mockResolvedValueOnce([]);

    // Regression test: extractEntities used to walk every number from 1 up to
    // each counter, so a large startFrom blocked the server for the whole
    // counter range even when nothing was masked.
    const start = Date.now();
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello", startFrom: { PERSON: 100_000_000 } }),
    });
    const elapsedMs = Date.now() - start;

    expect(res.status).toBe(200);
    const body = (await res.json()) as { masked: string; entities: unknown[] };
    expect(body.masked).toBe("Hello");
    expect(body.entities).toEqual([]);
    expect(elapsedMs).toBeLessThan(1000);
  });

  test("respects detect parameter for PII only", async () => {
    mockDetectPII.mockResolvedValueOnce([]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Test text",
        detect: ["pii"],
      }),
    });

    expect(res.status).toBe(200);
    expect(mockDetectPII).toHaveBeenCalled();
  });

  test("masks secrets when detected", async () => {
    // Skip PII detection
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
        detect: ["secrets"],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      entities: { type: string }[];
    };
    expect(body.masked).toContain("[[PEM_PRIVATE_KEY_1]]");
    expect(body.entities.some((e) => e.type === "PEM_PRIVATE_KEY")).toBe(true);
  });

  test("returns counters for multi-turn support", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "EMAIL_ADDRESS", start: 5, end: 21, score: 0.9 },
    ]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "John john@example.com" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      counters: Record<string, number>;
    };
    expect(body.counters.PERSON).toBe(1);
    expect(body.counters.EMAIL_ADDRESS).toBe(1);
  });

  test("masks both PII and secrets in single request (default behavior)", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 8, end: 24, score: 0.9 },
    ]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Contact john@example.com with key -----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      context: Record<string, string>;
      entities: { type: string; placeholder: string }[];
    };

    // Both PII and secrets should be masked
    expect(body.masked).toContain("[[EMAIL_ADDRESS_1]]");
    expect(body.masked).toContain("[[PEM_PRIVATE_KEY_1]]");

    // Context should contain mappings for both
    expect(body.context["[[EMAIL_ADDRESS_1]]"]).toBe("john@example.com");
    expect(body.context["[[PEM_PRIVATE_KEY_1]]"]).toBeDefined();

    // Entities should include both types
    expect(body.entities.some((e) => e.type === "EMAIL_ADDRESS")).toBe(true);
    expect(body.entities.some((e) => e.type === "PEM_PRIVATE_KEY")).toBe(true);
  });

  test("masks a connection string as a secret even when a PII email span overlaps it", async () => {
    // Mock mirrors the real email detector: matches only if the email survived (i.e. secrets ran first).
    mockDetectPII.mockImplementationOnce((text: string) => {
      const m = text.match(/[\w.+-]+@[\w.-]+\.\w+/);
      return Promise.resolve(
        m && m.index !== undefined
          ? [
              {
                entity_type: "EMAIL_ADDRESS",
                start: m.index,
                end: m.index + m[0].length,
                score: 0.9,
              },
            ]
          : [],
      );
    });

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Connection: postgres://admin:S3cretPass@db.example.com:5432/appdb",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      entities: { type: string }[];
    };
    expect(body.masked).toContain("[[CONNECTION_STRING_1]]");
    expect(body.entities.some((e) => e.type === "CONNECTION_STRING")).toBe(true);
    expect(body.masked).not.toContain("[[EMAIL_ADDRESS");
    expect(body.entities.some((e) => e.type === "EMAIL_ADDRESS")).toBe(false);
  });

  test("denylist does not corrupt an existing secret placeholder", async () => {
    const previousDenylist = testConfig.masking.denylist;
    testConfig.masking.denylist = [{ pattern: "\\d+", type: "NUM", regex: true }];
    mockDetectPII.mockResolvedValueOnce([]);

    try {
      const res = await app.request("/api/mask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Connection: postgres://admin:S3cretPass@db.example.com:5432/appdb",
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        masked: string;
        context: Record<string, string>;
        entities: { type: string }[];
      };
      expect(body.masked).toContain("[[CONNECTION_STRING_1]]");
      expect(body.masked).not.toContain("[[NUM");
      expect(body.masked).not.toContain("STRING_[[");
      expect(body.entities.some((e) => e.type === "NUM")).toBe(false);
      expect(body.context["[[CONNECTION_STRING_1]]"]).toContain("postgres://");
    } finally {
      testConfig.masking.denylist = previousDenylist;
    }
  });

  test("masks a detector fragment beside a secret placeholder without corrupting it", async () => {
    const connectionString = "postgres://admin:S3cretPass@db.example.com:5432/appdb";
    mockDetectPII.mockImplementationOnce((text: string) => {
      expect(text).toBe("hunter2 [[CONNECTION_STRING_1]]");
      return Promise.resolve([
        {
          entity_type: "PERSON",
          start: 0,
          end: text.length,
          score: 0.93,
        },
      ]);
    });

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `hunter2 ${connectionString}` }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      context: Record<string, string>;
      entities: { type: string; placeholder: string }[];
    };
    expect(body.masked).toBe("[[PERSON_1]][[CONNECTION_STRING_1]]");
    expect(body.context["[[PERSON_1]]"]).toBe("hunter2 ");
    expect(body.context["[[CONNECTION_STRING_1]]"]).toBe(connectionString);
    expect(body.entities).toContainEqual({
      type: "CONNECTION_STRING",
      placeholder: "[[CONNECTION_STRING_1]]",
    });
    expect(body.entities).toContainEqual({ type: "PERSON", placeholder: "[[PERSON_1]]" });
  });

  test("returns 400 for malformed JSON", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not valid json",
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("validation_error");
  });

  test("returns 503 when PII detection fails", async () => {
    mockDetectPII.mockRejectedValueOnce(new Error("Detector connection failed"));

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Contact john@example.com" }),
    });

    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      error: { type: string; message: string; details: { message: string }[] };
    };
    expect(body.error.type).toBe("detection_error");
    expect(body.error.message).toBe("PII detection failed");
    expect(body.error.details[0].message).toBe("Detector connection failed");
  });

  test("respects multiple entity types in startFrom", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "EMAIL_ADDRESS", start: 5, end: 21, score: 0.9 },
    ]);

    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "John john@example.com",
        startFrom: { PERSON: 3, EMAIL_ADDRESS: 7 },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      counters: Record<string, number>;
    };
    expect(body.masked).toContain("[[PERSON_4]]");
    expect(body.masked).toContain("[[EMAIL_ADDRESS_8]]");
    expect(body.counters.PERSON).toBe(4);
    expect(body.counters.EMAIL_ADDRESS).toBe(8);
  });

  test("skips both detections when detect is empty array", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "john@example.com -----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
        detect: [],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      masked: string;
      entities: unknown[];
    };
    // Nothing should be masked when detect is empty
    expect(body.masked).toContain("john@example.com");
    expect(body.masked).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(body.entities).toHaveLength(0);
  });
});

describe("POST /api/mask with conversation_id", () => {
  type MaskBody = {
    masked: string;
    context: Record<string, string>;
    counters: Record<string, number>;
    entities: { type: string; placeholder: string }[];
  };

  async function mask(body: Record<string, unknown>): Promise<MaskBody> {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as MaskBody;
  }

  beforeEach(() => {
    getConversationStore().clear();
    // Conversation persistence is disabled by default; enable it for these tests.
    testConfig.conversation_persistence = {
      ...testConfig.conversation_persistence,
      enabled: true,
    };
  });

  test("reuses placeholders for values seen earlier in the conversation", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    const first = await mask({ text: "John and Jane", conversation_id: "conv-1" });
    expect(first.masked).toBe("[[PERSON_1]] and [[PERSON_2]]");

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 9, end: 13, score: 0.9 }]);
    const second = await mask({ text: "where is John?", conversation_id: "conv-1" });
    expect(second.masked).toBe("where is [[PERSON_1]]?");
    // The context accumulates across the conversation
    expect(second.context["[[PERSON_1]]"]).toBe("John");
    expect(second.context["[[PERSON_2]]"]).toBe("Jane");
    expect(second.counters.PERSON).toBe(2);
    // The counter didn't move, but the placeholder still replaced text
    expect(second.entities).toEqual([{ type: "PERSON", placeholder: "[[PERSON_1]]" }]);
  });

  test("lists a reused placeholder in entities", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 8, end: 24, score: 0.9 },
    ]);
    const first = await mask({ text: "Contact john@example.com", conversation_id: "conv-1" });
    expect(first.entities).toEqual([{ type: "EMAIL_ADDRESS", placeholder: "[[EMAIL_ADDRESS_1]]" }]);

    // Same value again: the counter stays at 1, but the placeholder replaced
    // text in this request too
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "EMAIL_ADDRESS", start: 8, end: 24, score: 0.9 },
    ]);
    const second = await mask({ text: "Contact john@example.com", conversation_id: "conv-1" });
    expect(second.masked).toBe("Contact [[EMAIL_ADDRESS_1]]");
    expect(second.counters.EMAIL_ADDRESS).toBe(1);
    expect(second.entities).toEqual([
      { type: "EMAIL_ADDRESS", placeholder: "[[EMAIL_ADDRESS_1]]" },
    ]);
  });

  test("orders entities by type and number, not by position in the text", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    await mask({ text: "John and Jane", conversation_id: "conv-1" });

    // Jane (PERSON_2) comes first in the text, John (PERSON_1) second
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    const second = await mask({ text: "Jane and John", conversation_id: "conv-1" });
    expect(second.masked).toBe("[[PERSON_2]] and [[PERSON_1]]");
    expect(second.entities).toEqual([
      { type: "PERSON", placeholder: "[[PERSON_1]]" },
      { type: "PERSON", placeholder: "[[PERSON_2]]" },
    ]);
  });

  test("lists a placeholder once when its value repeats in the text", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    const first = await mask({ text: "John and John", conversation_id: "conv-1" });
    expect(first.masked).toBe("[[PERSON_1]] and [[PERSON_1]]");
    expect(first.entities).toEqual([{ type: "PERSON", placeholder: "[[PERSON_1]]" }]);
  });

  test("lists a reused secret placeholder in entities", async () => {
    const text = "Connection: postgres://admin:S3cretPass@db.example.com:5432/appdb";
    mockDetectPII.mockResolvedValueOnce([]);
    const first = await mask({ text, conversation_id: "conv-1" });
    expect(first.masked).toContain("[[CONNECTION_STRING_1]]");

    mockDetectPII.mockResolvedValueOnce([]);
    const second = await mask({ text, conversation_id: "conv-1" });
    expect(second.masked).toContain("[[CONNECTION_STRING_1]]");
    expect(second.counters.CONNECTION_STRING).toBe(1);
    expect(second.entities).toEqual([
      { type: "CONNECTION_STRING", placeholder: "[[CONNECTION_STRING_1]]" },
    ]);
  });

  test("extends a short hit to the full value from an earlier request", async () => {
    const address = "Goethestraße 7a, 80336 München";
    const hit = (value: string) => ({
      entity_type: "LOCATION",
      start: address.indexOf(value),
      end: address.indexOf(value) + value.length,
      score: 0.9,
    });
    mockDetectPII.mockResolvedValueOnce([hit(address)]);
    await mask({ text: address, conversation_id: "conv-1" });
    mockDetectPII.mockResolvedValueOnce([hit("80336 München")]);
    const second = await mask({ text: address, conversation_id: "conv-1" });

    expect(second.masked).toBe("[[LOCATION_1]]");
    expect(second.entities).toEqual([{ type: "LOCATION", placeholder: "[[LOCATION_1]]" }]);
  });

  test("continues numbering for new values within a conversation", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    await mask({ text: "John and Jane", conversation_id: "conv-1" });

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 4, end: 8, score: 0.9 }]);
    const second = await mask({ text: "and Mary?", conversation_id: "conv-1" });
    expect(second.masked).toBe("and [[PERSON_3]]?");
    expect(second.context["[[PERSON_3]]"]).toBe("Mary");
  });

  test("keeps conversations isolated by conversation_id", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    await mask({ text: "John and Jane", conversation_id: "conv-1" });

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const other = await mask({ text: "John", conversation_id: "conv-2" });
    expect(other.masked).toBe("[[PERSON_1]]");
    // conv-2 has its own fresh mapping: no knowledge of conv-1's Jane
    expect(other.context["[[PERSON_2]]"]).toBeUndefined();
    expect(Object.keys(other.context)).toHaveLength(1);
  });

  test("requests without conversation_id do not share conversation state", async () => {
    mockDetectPII.mockResolvedValueOnce([
      { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      { entity_type: "PERSON", start: 9, end: 13, score: 0.9 },
    ]);
    const first = await mask({ text: "John and Jane" });
    expect(first.masked).toBe("[[PERSON_1]] and [[PERSON_2]]");

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const second = await mask({ text: "John" });
    // Per-request behavior is unchanged: numbering restarts
    expect(second.masked).toBe("[[PERSON_1]]");
    expect(Object.keys(second.context)).toHaveLength(1);
    expect(getConversationStore().size).toBe(0);
  });

  test("startFrom raises conversation counters", async () => {
    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    await mask({ text: "John", conversation_id: "conv-1" });

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const second = await mask({
      text: "Jane",
      conversation_id: "conv-1",
      startFrom: { PERSON: 5 },
    });
    expect(second.masked).toBe("[[PERSON_6]]");
    expect(second.counters.PERSON).toBe(6);
  });

  test("a lower startFrom does not renumber existing conversation placeholders", async () => {
    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    await mask({ text: "John", conversation_id: "conv-1" });

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const second = await mask({
      text: "Jane",
      conversation_id: "conv-1",
      startFrom: { PERSON: 0 },
    });
    // Jane gets the next number; John keeps [[PERSON_1]]
    expect(second.masked).toBe("[[PERSON_2]]");
    expect(second.context["[[PERSON_1]]"]).toBe("John");
    expect(second.context["[[PERSON_2]]"]).toBe("Jane");

    // A value that was already masked keeps its placeholder and unmasks to
    // the right value
    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const third = await mask({ text: "John", conversation_id: "conv-1" });
    expect(third.masked).toBe("[[PERSON_1]]");
    expect(third.context["[[PERSON_1]]"]).toBe("John");
  });

  test("conversation state persists across requests without entities", async () => {
    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    await mask({ text: "John", conversation_id: "conv-1" });

    mockDetectPII.mockResolvedValueOnce([]);
    const second = await mask({ text: "hello there", conversation_id: "conv-1" });
    expect(second.masked).toBe("hello there");
    expect(second.context["[[PERSON_1]]"]).toBe("John");

    mockDetectPII.mockResolvedValueOnce([{ entity_type: "PERSON", start: 0, end: 4, score: 0.9 }]);
    const third = await mask({ text: "Jane", conversation_id: "conv-1" });
    expect(third.masked).toBe("[[PERSON_2]]");
  });

  test("ignores conversation_id when conversation persistence is disabled", async () => {
    const previous = testConfig.conversation_persistence;
    testConfig.conversation_persistence = { ...previous, enabled: false };

    try {
      mockDetectPII.mockResolvedValueOnce([
        { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      ]);
      const first = await mask({ text: "John", conversation_id: "conv-1" });
      expect(first.masked).toBe("[[PERSON_1]]");

      mockDetectPII.mockResolvedValueOnce([
        { entity_type: "PERSON", start: 0, end: 4, score: 0.9 },
      ]);
      const second = await mask({ text: "Jane", conversation_id: "conv-1" });
      // No state is retained while disabled: numbering restarts
      expect(second.masked).toBe("[[PERSON_1]]");
      expect(Object.keys(second.context)).toHaveLength(1);
    } finally {
      testConfig.conversation_persistence = previous;
    }
  });

  test("returns 400 for an empty conversation_id", async () => {
    const res = await app.request("/api/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "John", conversation_id: "" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: { type: string; details: { path: string; message: string }[] };
    };
    expect(body.error.type).toBe("validation_error");
    expect(body.error.details).toEqual([{ path: "conversation_id", message: expect.any(String) }]);
  });
});
