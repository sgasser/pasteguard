import { afterEach, describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { getConfig } from "../config";
import { getLogger, Logger, normalizeRequestSource } from "../logging/logger";
import { filterAllowlistedEntities, type PIIDetectionResult, PIIDetector } from "../pii/detect";

const mockAnalyzeRequest = mock<() => Promise<PIIDetectionResult>>(() =>
  Promise.resolve({
    hasPII: false,
    spanEntities: [],
    allEntities: [],
    scanTimeMs: 0,
  }),
);
const mockLogRequest = mock(() => {});

mock.module("../pii/detect", () => ({
  PIIDetector,
  filterAllowlistedEntities,
  getPIIDetector: () => ({
    analyzeRequest: mockAnalyzeRequest,
    detectPII: mock(() => Promise.resolve([])),
    healthCheck: mock(() => Promise.resolve(true)),
  }),
}));

mock.module("../logging/logger", () => ({
  getLogger,
  Logger,
  logRequest: mockLogRequest,
  normalizeRequestSource,
}));

const { codexRoutes } = await import("./codex");

const app = new Hono();
app.route("/codex", codexRoutes);

const originalFetch = globalThis.fetch;
const config = getConfig();
const originalMode = config.mode;
const originalSecretsAction = config.secrets_detection.action;
const originalShowMarkers = config.masking.show_markers;
const originalMarkerText = config.masking.marker_text;

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  config.mode = originalMode;
  config.secrets_detection.action = originalSecretsAction;
  config.masking.show_markers = originalShowMarkers;
  config.masking.marker_text = originalMarkerText;
  mockAnalyzeRequest.mockResolvedValue({
    hasPII: false,
    spanEntities: [],
    allEntities: [],
    scanTimeMs: 0,
  });
  mockLogRequest.mockClear();
});

describe("Codex proxy", () => {
  test("inspects and forwards POST /codex/responses to the configured Codex upstream", async () => {
    const calls: CapturedRequest[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.clone().text(),
      });
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-5.5",
        input: "Reply ok",
        stream: true,
        client_metadata: { "x-codex-turn-metadata": '{"turn_id":"t1","workspaces":{"/work":{}}}' },
      }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      `${getConfig().providers.codex.base_url.replace(/\/$/, "")}/responses`,
    );
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("authorization")).toBe("Bearer chatgpt-token");
    expect(JSON.parse(calls[0].body)).toEqual({
      model: "gpt-5.5",
      input: "Reply ok",
      stream: true,
      client_metadata: { "x-codex-turn-metadata": '{"turn_id":"t1"}' },
    });
    expect(mockLogRequest).toHaveBeenCalled();
  });

  test("forwards client headers without PasteGuard or transport headers on protected responses", async () => {
    let upstreamHeaders = new Headers();
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      upstreamHeaders = new Headers(init?.headers);
      return Response.json({ output: [] });
    }) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: "Reply ok" }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "X-Future-Provider-Feature": "enabled",
        "X-PasteGuard-Internal": "private",
        "X-OpenWebUI-User-Email": "identity@example.com",
        "X-OpenWebUI-Chat-Id": "chat-123",
        "X-Codex-Turn-Metadata": "{}",
        Host: "pasteguard.example",
        "X-Forwarded-Host": "client-supplied.example",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": "999",
        Connection: "keep-alive, X-Client-Connection",
        "Keep-Alive": "timeout=5",
        "X-Client-Connection": "private",
      },
    });

    expect(res.status).toBe(200);
    expect(upstreamHeaders.get("authorization")).toBe("Bearer chatgpt-token");
    expect(upstreamHeaders.get("x-future-provider-feature")).toBe("enabled");
    expect(upstreamHeaders.get("x-forwarded-host")).toBe("pasteguard.example");
    expect(upstreamHeaders.get("content-type")).toBe("application/json");
    for (const name of [
      "x-pasteguard-internal",
      "x-openwebui-user-email",
      "x-openwebui-chat-id",
      "x-codex-turn-metadata",
      "host",
      "content-length",
      "content-encoding",
      "connection",
      "keep-alive",
      "x-client-connection",
    ]) {
      expect(upstreamHeaders.has(name)).toBe(false);
    }
  });

  test("masks PII in POST /codex/responses and logs it for the dashboard", async () => {
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities: [[{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }]],
      allEntities: [{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }],
      scanTimeMs: 3,
    });

    const calls: CapturedRequest[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.clone().text(),
      });
      return Promise.resolve(
        new Response("data: {}\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
    }) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: "Email john@example.com" }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-PasteGuard-Provider")).toBe("codex");
    expect(res.headers.get("X-PasteGuard-PII-Detected")).toBe("true");
    expect(res.headers.get("X-PasteGuard-PII-Masked")).toBe("true");
    expect(JSON.parse(calls[0].body)).toEqual({
      model: "gpt-5.5",
      input: "Email [[EMAIL_ADDRESS_1]]",
    });
    expect(mockLogRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        statusCode: 200,
      }),
      null,
    );
  });

  test.each([
    ["the detector finds nothing there", undefined],
    ["the detector finds only a part there", "80336 München"],
  ])("masks a known address in earlier tool calls when %s", async (_, found) => {
    const address = "Goethestraße 7a, 80336 München";
    const said = `Karl wohnt in der ${address}`;
    const input = `search Karl ${address}`;
    const args = JSON.stringify({ q: `Karl ${address}` });
    const hits = (text: string, value?: string) =>
      value
        ? [
            {
              entity_type: "LOCATION",
              start: text.indexOf(value),
              end: text.indexOf(value) + value.length,
              score: 0.9,
            },
          ]
        : [];
    const spanEntities = [hits(said, address), hits(input, found), hits(args, found)];
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities,
      allEntities: spanEntities.flat(),
      scanTimeMs: 1,
    });
    let upstreamBody: { input: Array<Record<string, unknown>> } | undefined;
    globalThis.fetch = (async (_target: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body));
      return Response.json({ id: "resp_1", output: [] });
    }) as typeof fetch;

    const response = await app.request("/codex/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: said }] },
          { type: "custom_tool_call", call_id: "c1", name: "exec", input },
          { type: "function_call", call_id: "c2", name: "search", arguments: args },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody?.input[1].input).toBe("search Karl [[LOCATION_1]]");
    expect(upstreamBody?.input[2].arguments).toBe('{"q":"Karl [[LOCATION_1]]"}');
  });

  test.each([
    {
      name: "keeps placeholders intact when a known value is part of their name",
      output: "LOCATION VARCHAR(80)",
      value: "LOCATION",
      masked: "[[LOCATION_2]] VARCHAR(80)",
    },
    {
      name: "does not search tool outputs for known values",
      output: "listen [::]:80; use std::fs::File;",
      value: "::",
      masked: "listen [[[LOCATION_2]]]:80; use std::fs::File;",
    },
  ])("$name", async ({ output, value, masked }) => {
    const address = "Goethestraße 7a, 80336 München";
    const args = JSON.stringify({ q: address });
    const texts = [
      [address, address],
      [output, value],
      [`echo ${address}`, address],
      [args, address],
    ];
    const spanEntities = texts.map(([text, found]) => {
      const start = text.indexOf(found);
      return [{ entity_type: "LOCATION", start, end: start + found.length, score: 0.9 }];
    });
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities,
      allEntities: spanEntities.flat(),
      scanTimeMs: 1,
    });
    let upstreamBody: { input: Array<Record<string, unknown>> } | undefined;
    globalThis.fetch = (async (_target: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body));
      return Response.json({ id: "resp_1", output: upstreamBody?.input });
    }) as typeof fetch;
    const input = [
      { type: "message", role: "user", content: address },
      { type: "custom_tool_call_output", call_id: "c1", output },
      { type: "custom_tool_call", call_id: "c2", name: "exec", input: `echo ${address}` },
      { type: "function_call", call_id: "c3", name: "search", arguments: args },
    ];

    const response = await app.request("/codex/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody?.input[0].content).toBe("[[LOCATION_1]]");
    expect(upstreamBody?.input[1].output).toBe(masked);
    expect(upstreamBody?.input[2].input).toBe("echo [[LOCATION_1]]");
    expect(upstreamBody?.input[3].arguments).toBe('{"q":"[[LOCATION_1]]"}');
    expect(((await response.json()) as { output: unknown }).output).toEqual(input);
  });

  test.each([
    {
      name: "masks a known two-line address in full when only a part is found in the arguments",
      known: "Goethestraße 7a\n80336 München",
      query: "Goethestraße 7a\n80336 München",
      found: "Goethestraße 7a",
      masked: '{"q":"[[LOCATION_1]]","n":1}',
    },
    {
      name: "keeps the arguments valid when a known value ends with a quote",
      known: 'Goethestraße 7a"',
      query: "Goethestraße 7a",
      found: "Goethestraße 7a",
      masked: '{"q":"[[LOCATION_2]]","n":1}',
    },
  ])("$name", async ({ known, query, found, masked }) => {
    const args = JSON.stringify({ q: query, n: 1 });
    const start = args.indexOf(found);
    const spanEntities = [
      [{ entity_type: "LOCATION", start: 0, end: known.length, score: 0.9 }],
      [{ entity_type: "LOCATION", start, end: start + found.length, score: 0.9 }],
    ];
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities,
      allEntities: spanEntities.flat(),
      scanTimeMs: 1,
    });
    let upstreamBody: { input: Array<Record<string, unknown>> } | undefined;
    globalThis.fetch = (async (_target: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body));
      return Response.json({ id: "resp_1", output: upstreamBody?.input });
    }) as typeof fetch;
    const input = [
      { type: "message", role: "user", content: known },
      { type: "function_call", call_id: "c1", name: "search", arguments: args },
    ];

    const response = await app.request("/codex/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody?.input[1].arguments).toBe(masked);
    expect(((await response.json()) as { output: unknown }).output).toEqual(input);
  });

  test("masks a known two-line address in full when another call already holds all of it", async () => {
    const address = "Goethestraße 7a\n80336 München";
    const args = JSON.stringify({ q: address });
    const hits = [address, JSON.stringify(address).slice(1, -1), "Goethestraße 7a"];
    const spanEntities = [address, args, args].map((text, i) => {
      const start = text.indexOf(hits[i]);
      return [{ entity_type: "LOCATION", start, end: start + hits[i].length, score: 0.9 }];
    });
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities,
      allEntities: spanEntities.flat(),
      scanTimeMs: 1,
    });
    let upstreamBody = "";
    globalThis.fetch = (async (_target: string | URL | Request, init?: RequestInit) => {
      upstreamBody = String(init?.body);
      return Response.json({ id: "resp_1", output: [] });
    }) as typeof fetch;

    const response = await app.request("/codex/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [
          { type: "message", role: "user", content: address },
          { type: "function_call", call_id: "c1", name: "search", arguments: args },
          { type: "function_call", call_id: "c2", name: "search", arguments: args },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody).not.toContain("Goethestraße");
    expect(upstreamBody).not.toContain("80336 München");
  });

  test.each([
    {
      name: "keeps the line break when the detector takes its n for a part of the address",
      args: { text: "to\nbob@example.com" },
      entity: "EMAIL_ADDRESS",
      found: "nbob@example.com",
      masked: '{"text":"to\\n[[EMAIL_ADDRESS_1]]"}',
    },
    {
      name: "masks a letter whose escape the detector finds only in part",
      args: '{"to":"\\u003c\\u00e9lodie@example.com\\u003e"}',
      entity: "EMAIL_ADDRESS",
      found: "u00e9lodie@example.com",
      masked: '{"to":"\\u003c[[EMAIL_ADDRESS_1]]\\u003e"}',
    },
    {
      name: "keeps the closing quote after an .env line",
      args: { cmd: "cat > .env <<EOF\nDB_PASSWORD=hunter22secret" },
      masked: '{"cmd":"cat > .env <<EOF\\n[[ENV_PASSWORD_1]]"}',
    },
    {
      name: "masks a password in arguments with millions of escapes",
      args: { cmd: `echo DB_PASSWORD=hunter22secret ${"\n".repeat(1_500_000)}` },
      masked: `{"cmd":"echo [[ENV_PASSWORD_1]] ${"\\n".repeat(1_500_000)}"}`,
    },
    {
      name: "quotes the placeholder of a number",
      args: { card: 4111111111111111, count: 3 },
      entity: "CREDIT_CARD",
      found: "4111111111111111",
      masked: '{"card":"[[CREDIT_CARD_1]]","count":3}',
      restored: { card: "4111111111111111", count: 3 },
    },
    {
      name: "masks each key and value of a secret that covers several",
      args: '{"db":"postgres://localhost/app","constructor":false,"user":"bob@example.com"}',
      command: "add user",
      masked:
        '{"db":"[[CONNECTION_STRING_1]]","[[CONNECTION_STRING_2]]":false,"[[CONNECTION_STRING_3]]":"[[CONNECTION_STRING_4]]"}',
      maskedCommand: "add user",
    },
    {
      name: "masks a two-line address from the arguments in another tool call",
      args: { to: "Goethestraße 7a\n80336 München" },
      command: "echo 'Goethestraße 7a\n80336 München'",
      entity: "LOCATION",
      found: "Goethestraße 7a\\n80336 München",
      masked: '{"to":"[[LOCATION_1]]"}',
      maskedCommand: "echo '[[LOCATION_1]]'",
    },
    {
      name: "masks a two-line address where another tool call quotes the arguments",
      args: { to: "Goethestraße 7a\n80336 München" },
      command: 'send({"to":"Goethestraße 7a\\n80336 München"})',
      entity: "LOCATION",
      found: "Goethestraße 7a\\n80336 München",
      masked: '{"to":"[[LOCATION_1]]"}',
      maskedCommand: 'send({"to":"[[LOCATION_2]]"})',
    },
  ])("$name", async ({ args, command = "ls", entity, found, masked, maskedCommand, restored }) => {
    const text = typeof args === "string" ? args : JSON.stringify(args);
    const start = text.indexOf(found ?? "");
    const hits = found
      ? [{ entity_type: String(entity), start, end: start + found.length, score: 0.9 }]
      : [];
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: hits.length > 0,
      spanEntities: [hits, []],
      allEntities: hits,
      scanTimeMs: 1,
    });
    let upstreamBody: { input: Array<Record<string, unknown>> } | undefined;
    globalThis.fetch = (async (_target: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body));
      return Response.json({ id: "resp_1", output: upstreamBody?.input });
    }) as typeof fetch;

    const response = await app.request("/codex/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [
          { type: "function_call", call_id: "c1", name: "run", arguments: text },
          { type: "custom_tool_call", call_id: "c2", name: "exec", input: command },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody?.input[0].arguments).toBe(masked);
    expect(upstreamBody?.input[1].input).toBe(maskedCommand ?? command);
    const { output } = (await response.json()) as { output: Array<Record<string, string>> };
    expect(JSON.parse(output[0].arguments)).toEqual(restored ?? JSON.parse(text));
    expect(output[1].input).toBe(command);
  });

  test("masks and logs Codex MCP output fields", async () => {
    const calls: CapturedRequest[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.clone().text(),
      });
      return Promise.resolve(
        Response.json({
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
        }),
      );
    }) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Find ANSWER_CODE in the file output.",
              },
            ],
          },
          {
            type: "mcp_tool_call",
            output: "mcp output\nDATABASE_URL=postgres://mcp:secret@db.example.com/app",
          },
        ],
      }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);

    const forwarded = JSON.parse(calls[0].body) as {
      input: Array<{ output?: string }>;
    };
    expect(forwarded.input[1].output).toContain("[[CONNECTION_STRING_1]]");
    expect(forwarded.input[1].output).not.toContain("postgres://mcp:secret");

    const logCalls = mockLogRequest.mock.calls as unknown as Array<
      [{ maskedContent?: string }, string | null]
    >;
    const logData = logCalls.at(-1)?.[0];
    expect(logData?.maskedContent).toContain("[mcp result]");
    expect(logData?.maskedContent).toContain("[[CONNECTION_STRING_1]]");
    expect(logData?.maskedContent).not.toContain("postgres://");
  });

  test("blocks sensitive Codex requests in route mode instead of forwarding them", async () => {
    config.mode = "route";
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities: [[{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }]],
      allEntities: [{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }],
      scanTimeMs: 3,
    });

    let fetchCalled = false;
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
      fetchCalled = true;
      return Promise.resolve(new Response("unexpected"));
    }) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: "Email john@example.com" }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(400);
    expect(fetchCalled).toBe(false);
    expect(res.headers.get("X-PasteGuard-Mode")).toBe("route");
    expect(res.headers.get("X-PasteGuard-Provider")).toBe("codex");
    expect(res.headers.get("X-PasteGuard-PII-Detected")).toBe("true");
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("route_mode_not_supported");
    expect(mockLogRequest).toHaveBeenCalledTimes(1);
  });

  test("unmasks JSON responses when Codex returns non-streaming output", async () => {
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities: [[{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }]],
      allEntities: [{ entity_type: "EMAIL_ADDRESS", start: 6, end: 22, score: 0.99 }],
      scanTimeMs: 3,
    });

    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        Response.json({
          output: [
            {
              content: [{ type: "output_text", text: "Email [[EMAIL_ADDRESS_1]]" }],
            },
          ],
        }),
      )) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: "Email john@example.com" }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      output: [
        {
          content: [{ type: "output_text", text: "Email john@example.com" }],
        },
      ],
    });
  });

  test("unmasks streaming JSON without breaking escaped response text", async () => {
    const secret =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";

    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        new Response(
          'data: {"type":"response.output_text.delta","delta":"Key [[PEM_PRIVATE_KEY_1]]"}\n\n',
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
      )) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: `Key ${secret}` }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const parsed = JSON.parse(dataLine!.slice(6)) as { delta: string };
    expect(parsed.delta).toBe(`Key ${secret}`);
  });

  test("unmasks streamed function-call arguments without breaking inner JSON", async () => {
    const person = 'Jane "JJ" \\vault\nline\t\u0001 café 😀';
    const input = `Person ${person}`;
    const entity = {
      entity_type: "PERSON",
      start: input.indexOf(person),
      end: input.indexOf(person) + person.length,
      score: 0.99,
    };
    mockAnalyzeRequest.mockResolvedValueOnce({
      hasPII: true,
      spanEntities: [[entity]],
      allEntities: [entity],
      scanTimeMs: 3,
    });
    const deltas = [
      { delta: '{"person":"[[PER', sequence_number: 1 },
      { delta: 'SON_1]]"}', sequence_number: 2 },
    ];
    const sse = `${deltas
      .map(
        (delta) =>
          `data: ${JSON.stringify({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            output_index: 0,
            ...delta,
          })}\n\n`,
      )
      .join("")}data: [DONE]\n\n`;
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      )) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input, stream: true }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });
    const text = await res.text();
    const restoredDeltas = text
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)) as { delta: string })
      .map((event) => event.delta)
      .join("");

    expect(res.status).toBe(200);
    expect(JSON.parse(restoredDeltas)).toEqual({ person });
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  test("adds markers to streamed Codex secrets when show_markers is true", async () => {
    config.masking.show_markers = true;
    config.masking.marker_text = "[protected]";

    const secret =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";

    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        new Response(
          'data: {"type":"response.output_text.delta","delta":"Key [[PEM_PRIVATE_KEY_1]]"}\n\n',
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
      )) as typeof fetch;

    const res = await app.request("/codex/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: `Key ${secret}` }),
      headers: {
        Authorization: "Bearer chatgpt-token",
        "Content-Type": "application/json",
      },
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const parsed = JSON.parse(dataLine!.slice(6)) as { delta: string };
    expect(parsed.delta).toBe(`Key [protected]${secret}`);
  });

  test("logs only an error when a non-streaming Codex response is invalid JSON", async () => {
    const originalConsoleError = console.error;
    console.error = mock(() => {}) as typeof console.error;
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        new Response("{", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )) as typeof fetch;

    try {
      const res = await app.request("/codex/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.5", input: "Reply ok" }),
        headers: {
          Authorization: "Bearer chatgpt-token",
          "Content-Type": "application/json",
        },
      });

      expect(res.status).toBe(502);
      expect(mockLogRequest).toHaveBeenCalledTimes(1);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("preserves query strings for model refresh requests", async () => {
    const calls: CapturedRequest[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.clone().text(),
      });
      return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    }) as typeof fetch;

    const res = await app.request("/codex/models?client_version=0.128.0", {
      headers: {
        Authorization: "Bearer chatgpt-token",
        "X-Future-Provider-Feature": "enabled",
        "X-PasteGuard-Internal": "private",
        Host: "pasteguard.example",
        "X-Forwarded-Host": "client-supplied.example",
        Connection: "X-Client-Connection",
        "X-Client-Connection": "private",
      },
    });

    expect(res.status).toBe(200);
    expect(calls[0].url).toBe(
      `${getConfig().providers.codex.base_url.replace(/\/$/, "")}/models?client_version=0.128.0`,
    );
    expect(calls[0].headers.get("authorization")).toBe("Bearer chatgpt-token");
    expect(calls[0].headers.get("x-future-provider-feature")).toBe("enabled");
    expect(calls[0].headers.get("x-forwarded-host")).toBe("pasteguard.example");
    expect(calls[0].headers.has("x-pasteguard-internal")).toBe(false);
    expect(calls[0].headers.has("host")).toBe(false);
    expect(calls[0].headers.has("connection")).toBe(false);
    expect(calls[0].headers.has("x-client-connection")).toBe(false);
  });
});
