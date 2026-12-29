import { describe, expect, test } from "bun:test";
import { dropCodexWorkspaces, type ResponsesRequest, responsesExtractor } from "./responses";

describe("Responses Text Extractor", () => {
  test("infers roles for instructions, messages, tools, and MCP items", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      instructions: "System Jane jane.system@example.com",
      input: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Assistant Alice alice.assistant@example.com" }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "User Bob bob.user@example.com" }],
        },
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nSystem context\n</INSTRUCTIONS>",
            },
            {
              type: "input_text",
              text: "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>",
            },
            {
              type: "input_text",
              text: "<system-reminder>Internal reminder</system-reminder>",
            },
          ],
        },
        {
          type: "function_call_output",
          output_text: "DATABASE_URL=postgres://admin:secret@db.example.com/app",
        },
        {
          type: "mcp_tool_call",
          output: "MCP result for Charlie charlie@example.com",
        },
        {
          type: "local_shell_call_output",
          output: "Shell output for Dana dana@example.com",
        },
      ],
    };

    expect(
      responsesExtractor.extractTexts(request).map((span) => ({
        path: span.path,
        role: span.role,
        text: span.text,
      })),
    ).toEqual([
      {
        path: "instructions",
        role: "system",
        text: "System Jane jane.system@example.com",
      },
      {
        path: "input[0].content[0].text",
        role: "assistant",
        text: "Assistant Alice alice.assistant@example.com",
      },
      {
        path: "input[1].content[0].text",
        role: "user",
        text: "User Bob bob.user@example.com",
      },
      {
        path: "input[2].content[0].text",
        role: "user",
        text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nSystem context\n</INSTRUCTIONS>",
      },
      {
        path: "input[2].content[1].text",
        role: "user",
        text: "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>",
      },
      {
        path: "input[2].content[2].text",
        role: "user",
        text: "<system-reminder>Internal reminder</system-reminder>",
      },
      {
        path: "input[3].output_text",
        role: "tool",
        text: "DATABASE_URL=postgres://admin:secret@db.example.com/app",
      },
      {
        path: "input[4].output",
        role: "mcp",
        text: "MCP result for Charlie charlie@example.com",
      },
      {
        path: "input[5].output",
        role: "tool",
        text: "Shell output for Dana dana@example.com",
      },
    ]);
  });

  test("extracts tool-call payloads that carry free text", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "code_interpreter_call",
          code: "send('erin@example.com')",
          outputs: [{ type: "logs", logs: "sent to erin@example.com" }],
        },
        { type: "web_search_call", action: { type: "search", query: "Frank frank@example.com" } },
        { type: "file_search_call", queries: ["Grace grace@example.com"] },
        {
          type: "local_shell_call",
          action: { type: "exec", command: ["mail", "heidi@example.com"] },
        },
        { type: "shell_call", action: { commands: ["curl -u ivan:secret https://example.com"] } },
        {
          type: "apply_patch_call",
          operation: { type: "update_file", diff: "+owner = judy@example.com" },
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "Cannot help Karl karl@example.com" }],
        },
      ],
    };

    const spans = responsesExtractor.extractTexts(request);
    expect(spans.map((span) => span.path)).toEqual([
      "input[0].code",
      "input[0].outputs[0].logs",
      "input[1].action.query",
      "input[2].queries[0]",
      "input[3].action.command[0]",
      "input[3].action.command[1]",
      "input[4].action.commands[0]",
      "input[5].operation.diff",
      "input[6].content[0].refusal",
    ]);

    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({ ...span, maskedText: "[masked]" })),
    );
    expect(JSON.stringify(masked)).not.toContain("@example.com");
    expect(JSON.stringify(masked)).not.toContain("ivan:secret");
  });

  test.each([
    [
      '{"turn_started_at_unix_ms":1798472175502,"workspaces":{"/work/jane":{}}}',
      { session_id: "s1", "x-codex-turn-metadata": '{"turn_started_at_unix_ms":1798472175502}' },
    ],
    ["folder /work/jane", { session_id: "s1" }],
  ])("drops the folder and git remotes from Codex turn metadata %p", (metadata, expected) => {
    const request = {
      input: "hi",
      client_metadata: { session_id: "s1", "x-codex-turn-metadata": metadata },
    };
    expect(dropCodexWorkspaces(request)).toEqual({ input: "hi", client_metadata: expected });
  });

  test("applyMasked writes back to a key containing dots and brackets", () => {
    // Keys are arbitrary (a shell env name can hold "." or brackets);
    // flattening one into the span path must not split it into nested
    // segments on the way back, or the real entry keeps its unmasked value.
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          "service.token": { text: "sk-live-123" },
          "a[0]": { text: "heidi@example.com" },
        },
      ],
    };
    const spans = responsesExtractor
      .extractTexts(request)
      .map((span) => ({ ...span, maskedText: "[masked]" }));
    expect(spans.map((span) => span.path)).toEqual([
      "input[0].service\\.token.text",
      "input[0].a\\[0\\].text",
    ]);
    const masked = responsesExtractor.applyMasked(request, spans);
    expect(JSON.stringify(masked)).not.toContain("sk-live-123");
    expect(JSON.stringify(masked)).not.toContain("heidi@example.com");
    expect(masked.input).toEqual([
      { "service.token": { text: "[masked]" }, "a[0]": { text: "[masked]" } },
    ]);
  });

  test("leaves a request without Codex turn metadata unchanged", () => {
    const request = { input: "hi", client_metadata: { session_id: "s1" } };
    expect(dropCodexWorkspaces(request)).toBe(request);
  });

  test("extracts shell env values and web search url/pattern", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "local_shell_call",
          action: {
            type: "exec",
            command: ["deploy"],
            env: { API_KEY: "sk-live-123", OWNER: "heidi@example.com" },
          },
        },
        {
          type: "web_search_call",
          action: {
            type: "open_page",
            url: "https://example.com/?token=secret&u=ivan@example.com",
            pattern: "judy@example.com",
          },
        },
      ],
    };

    const spans = responsesExtractor.extractTexts(request);
    expect(spans.map((span) => span.path)).toEqual([
      "input[0].action.command[0]",
      "input[0].action.env.API_KEY",
      "input[0].action.env.OWNER",
      "input[1].action.url",
      "input[1].action.pattern",
    ]);

    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({ ...span, maskedText: "[masked]" })),
    );
    expect(JSON.stringify(masked)).not.toContain("sk-live-123");
    expect(JSON.stringify(masked)).not.toContain("@example.com");
  });

  test("masks numeric function_call arguments as a JSON string", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "function_call",
          name: "pay",
          arguments: '{"card":4111111111111111,"count":3,"note":"hi"}',
        },
      ],
    };

    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({
        ...span,
        maskedText: span.text.replace("4111111111111111", "[[CREDIT_CARD_1]]"),
      })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(JSON.parse(item.arguments)).toEqual({
      card: "[[CREDIT_CARD_1]]",
      count: 3,
      note: "hi",
    });
  });

  test("targeted url/pattern/env do not match unrelated items", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
          url: "https://x/?u=a@example.com",
          pattern: "b@example.com",
          env: { K: "c@example.com" },
        },
        { type: "web_search_call", action: { type: "search", query: "q" } },
        { type: "local_shell_call", action: { type: "exec", command: ["ls"], env: { EMPTY: "" } } },
      ],
    };
    const paths = responsesExtractor.extractTexts(request).map((span) => span.path);
    expect(paths).not.toContain("input[0].url");
    expect(paths).not.toContain("input[0].pattern");
    expect(paths).not.toContain("input[0].env.K");
    expect(paths).toContain("input[1].action.query");
  });

  test("numeric arguments in arrays/nested quote placeholders, strings untouched", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "function_call",
          name: "pay",
          arguments:
            '{"cards":[4111111111111111,5500005555555559],"note":"[[CREDIT_CARD_9]]","neg":-4111111111111111}',
        },
      ],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({
        ...span,
        maskedText: span.text
          .replaceAll("4111111111111111", "[[CREDIT_CARD_1]]")
          .replaceAll("5500005555555559", "[[CREDIT_CARD_2]]"),
      })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(JSON.parse(item.arguments)).toEqual({
      cards: ["[[CREDIT_CARD_1]]", "[[CREDIT_CARD_2]]"],
      note: "[[CREDIT_CARD_9]]",
      neg: "-[[CREDIT_CARD_1]]",
    });
  });

  test.each(["[[foo_1]]", "[[FOO]]", "[[123]]"])(
    "bare non-placeholder %s is not quoted",
    (token) => {
      const request: ResponsesRequest = {
        model: "gpt-5.5",
        input: [
          {
            type: "function_call",
            name: "pay",
            arguments: `{"card":4111111111111111,"raw":${token}}`,
          },
        ],
      };
      const spans = responsesExtractor.extractTexts(request);
      const masked = responsesExtractor.applyMasked(
        request,
        spans.map((span) => ({
          ...span,
          maskedText: span.text.replace("4111111111111111", "[[CREDIT_CARD_1]]"),
        })),
      );
      const item = (masked.input as Array<{ arguments: string }>)[0];
      expect(item.arguments).toBe(`{"card":"[[CREDIT_CARD_1]]","raw":${token}}`);
    },
  );

  test("shell_call env and nested web-search sources are targeted, other calls are not", () => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [
        {
          type: "shell_call",
          action: { type: "exec", commands: ["deploy"], env: { TOKEN: "shell-secret" } },
        },
        {
          type: "web_search_call",
          action: {
            type: "search",
            query: "q",
            sources: [{ url: "https://example.com/?u=nested@example.com" }],
          },
        },
        {
          type: "function_call",
          name: "run",
          arguments: "{}",
          env: { TOKEN: "not-env" },
          url: "https://example.com/?u=other@example.com",
          pattern: "other@example.com",
        },
      ],
    };
    const paths = responsesExtractor.extractTexts(request).map((span) => span.path);
    expect(paths).toContain("input[0].action.env.TOKEN");
    expect(paths).toContain("input[1].action.sources[0].url");
    expect(paths).not.toContain("input[2].env.TOKEN");
    expect(paths).not.toContain("input[2].url");
    expect(paths).not.toContain("input[2].pattern");
  });

  test.each([
    ["4111111111111111", '"[[CREDIT_CARD_1]]"'],
    ["[4111111111111111, 3]", '["[[CREDIT_CARD_1]]", 3]'],
    [
      '{"4111111111111111":4111111111111111,"note":"a \\"[[CREDIT_CARD_9]]\\" b"}',
      '{"[[CREDIT_CARD_1]]":"[[CREDIT_CARD_1]]","note":"a \\"[[CREDIT_CARD_9]]\\" b"}',
    ],
  ])("numeric arguments boundary %s stays valid JSON", (args, expected) => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [{ type: "function_call", name: "pay", arguments: args }],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({
        ...span,
        maskedText: span.text.replaceAll("4111111111111111", "[[CREDIT_CARD_1]]"),
      })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(item.arguments).toBe(expected);
    expect(() => JSON.parse(item.arguments)).not.toThrow();
  });

  test("unchanged arguments keep their original bytes exactly", () => {
    // Spacing, a unicode escape, and number formatting (1.0e+03, 3.0)
    // would all change if the arguments were parsed and re-serialized.
    const args = '{ "note" : "\\u0041da", "ratio" : 1.0e+03, "count" : 3.0 }';
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [{ type: "function_call", name: "pay", arguments: args }],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({ ...span, maskedText: span.text })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(item.arguments).toBe(args);
  });

  test("masking one value leaves the other argument bytes untouched", () => {
    const args = '{ "card" : 4111111111111111, "note" : "\\u0041da", "ratio" : 1.0e+03 }';
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [{ type: "function_call", name: "pay", arguments: args }],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({
        ...span,
        maskedText: span.text.replace("4111111111111111", "[[CREDIT_CARD_1]]"),
      })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(item.arguments).toBe(
      '{ "card" : "[[CREDIT_CARD_1]]", "note" : "\\u0041da", "ratio" : 1.0e+03 }',
    );
  });

  test("invalid JSON arguments: unchanged scan keeps original bytes, escapes included", () => {
    // Trailing comma makes this invalid JSON; the scan sees the decoded
    // form ("Ada"), but with nothing masked the original bytes must win.
    const args = '{"note":"\\u0041da",}';
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [{ type: "function_call", name: "pay", arguments: args }],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({ ...span, maskedText: '{"note":"Ada",}' })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(item.arguments).toBe(args);
  });

  test.each([
    ['{"card":4111111111111111,}', '{"card":"[[CREDIT_CARD_1]]",}'],
    ['{"card":4111111111111111', '{"card":"[[CREDIT_CARD_1]]"'],
    ['{"card":-4111111111111111,}', '{"card":"-[[CREDIT_CARD_1]]",}'],
  ])("invalid JSON arguments %s still quote a masked numeric placeholder", (args, expected) => {
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      input: [{ type: "function_call", name: "pay", arguments: args }],
    };
    const spans = responsesExtractor.extractTexts(request);
    const masked = responsesExtractor.applyMasked(
      request,
      spans.map((span) => ({
        ...span,
        maskedText: span.text.replace("4111111111111111", "[[CREDIT_CARD_1]]"),
      })),
    );
    const item = (masked.input as Array<{ arguments: string }>)[0];
    expect(item.arguments).toBe(expected);
  });

  test("extracts tool descriptions with the system role, also those Codex sends in the input", () => {
    const tool = (description: string) => ({ type: "function", name: "db7", description });
    const request: ResponsesRequest = {
      model: "gpt-5.5",
      tools: [tool("Runs on db7")],
      input: [
        { role: "user", content: "hi" },
        { type: "additional_tools", tools: [{ type: "namespace", tools: [tool("Also on db7")] }] },
        { type: "mcp_list_tools", tools: [tool("MCP on db7")] },
      ],
    };
    const spans = responsesExtractor.extractTexts(request);
    expect(spans.map((span) => [span.role, span.text])).toEqual([
      ["system", "Runs on db7"],
      ["user", "hi"],
      ["system", "Also on db7"],
      ["system", "MCP on db7"],
    ]);
  });
});
