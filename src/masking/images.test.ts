import { afterEach, describe, expect, mock, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { getConfig } from "../config";
import * as detect from "../pii/detect";
import type { AnthropicRequest } from "../providers/anthropic/types";
import type { OpenAIRequest } from "../providers/openai/types";
import { anthropicExtractor } from "./extractors/anthropic";
import { openaiExtractor } from "./extractors/openai";
import { type ResponsesRequest, responsesExtractor } from "./extractors/responses";
import type { RequestExtractor } from "./types";

// Other test files replace the detector for the whole process.
const { PIIDetector } = detect;
mock.module("../pii/detect", () => ({ ...detect, getPIIDetector: () => new PIIDetector() }));

const { PrivacyPipelineDetectionError, processPrivacyPipeline } = await import(
  "../privacy/pipeline"
);

const originalFetch = globalThis.fetch;
const NAME = "Ada Byte";
const TOKEN = ["ghp", "a1B2".repeat(9)].join("_");

/** The "image" is its own text. Its words stand in a grid: 10 pixels per character, 20 per line. */
function read(text: string) {
  const words = [...text.matchAll(/\S+/g)].map(({ 0: word, index }) => {
    const line = text.slice(0, index).split("\n");
    const [left, top] = [line[line.length - 1].length * 10, (line.length - 1) * 20];
    const end = index + word.length;
    return { start: index, end, box: [left, top, left + word.length * 10, top + 20] };
  });
  return { text, words };
}

/** Detects "Ada Byte", also over two lines, and "Anna" as persons. Returns what the image service was asked to paint. */
function mockServices({ readStatus = 200, paintStatus = 200 } = {}) {
  const painted: Array<{ image: string; words: unknown[] }> = [];
  const persons = (text: string) =>
    [...text.matchAll(/Ada\sByte|Anna/g)].map(({ 0: name, index }) => ({
      entity_type: "PERSON",
      start: index,
      end: index + name.length,
      score: 1,
    }));
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(url.toString());
    const body = JSON.parse(init?.body as string);
    if (pathname === "/read") return Response.json(read(body.image), { status: readStatus });
    if (pathname === "/paint") {
      painted.push(body);
      const image = `painted ${painted.length}`;
      return Response.json({ image, media_type: "image/png" }, { status: paintStatus });
    }
    return Response.json(body.texts ? body.texts.map(persons) : persons(body.text));
  }) as unknown as typeof fetch;
  return painted;
}

function run<TRequest, TResponse>(
  request: TRequest,
  extractor: RequestExtractor<TRequest, TResponse>,
) {
  const config = getConfig();
  const pii_detection = { ...config.pii_detection, image_masker_url: "http://images.test" };
  return processPrivacyPipeline(request, { ...config, mode: "mask", pii_detection }, extractor);
}

const imageBlock = (data: string, media_type = "image/jpeg") => ({
  type: "image" as const,
  source: { type: "base64" as const, media_type, data },
});
const anthropic = (...contents: unknown[]) =>
  ({
    model: "claude",
    max_tokens: 1,
    messages: contents.map((content) => ({ role: "user", content })),
  }) as AnthropicRequest;

describe("text in images", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("is painted over with the placeholder that the same value has in the text", async () => {
    const painted = mockServices();
    const request = anthropic(
      [{ type: "text", text: "Anna asks" }, imageBlock(`owner: ${NAME}, on call\ntoken=${TOKEN}`)],
      `${NAME} called`,
    );
    const result = await run(request, anthropicExtractor);

    expect(painted.map(({ words }) => words)).toEqual([
      [
        // Both words of the name as one, with the comma behind it.
        { box: [70, 0, 160, 20], text: "[[PERSON_2]]," },
        { box: [0, 20, 460, 40], text: "token=[[API_KEY_GITHUB_1]]" },
      ],
    ]);
    expect(result.request.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "[[PERSON_1]] asks" },
          imageBlock("painted 1", "image/png"),
        ],
      },
      { role: "user", content: "[[PERSON_2]] called" },
    ]);
    expect(Object.values(result.piiMaskingContext?.mapping ?? {})).toEqual(["Anna", NAME]);
  });

  test("keeps its placeholders when the conversation goes on", async () => {
    const first = [imageBlock(NAME)];
    const painted = mockServices();
    await run(anthropic(first), anthropicExtractor);
    await run(anthropic(first, "Anna called", [imageBlock("Anna")]), anthropicExtractor);

    expect(painted[0].words).toEqual([{ box: [0, 0, 80, 20], text: "[[PERSON_1]]" }]);
    expect(painted[1]).toEqual(painted[0]);
    expect(painted[2].words).toEqual([{ box: [0, 0, 40, 20], text: "[[PERSON_2]]" }]);
  });

  test("covers every line of a value and writes the placeholder once", async () => {
    const painted = mockServices();
    await run(anthropic([imageBlock("x Ada\nByte y")]), anthropicExtractor);

    expect(painted[0].words).toEqual([
      { box: [20, 0, 50, 20], text: "[[PERSON_1]]" },
      { box: [0, 20, 40, 40], text: "" },
    ]);
  });

  test("is found in tool results, Chat Completions and Responses, but not behind a link", async () => {
    const painted = mockServices();
    const url = "data:image/png;base64,Anna";
    const link = "https://example.com/Anna.png";
    const toolResult = { type: "tool_result", tool_use_id: "t", content: [imageBlock("Anna")] };
    const { request: a } = await run(anthropic([toolResult]), anthropicExtractor);
    const chat = {
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url, detail: "high" } },
            { type: "image_url", image_url: { url: link } },
          ],
        },
      ],
    } as OpenAIRequest;
    const { request: b } = await run(chat, openaiExtractor);
    const responses: ResponsesRequest = {
      input: [
        { role: "user", content: [{ type: "input_image", image_url: url }] },
        { type: "function_call_output", output: [{ type: "input_image", image_url: url }] },
        { role: "user", content: [{ type: "input_image", image_url: link }] },
      ],
    };
    const { request: c } = await run(responses, responsesExtractor);

    expect(painted.map(({ words }) => words)).toEqual(
      Array(4).fill([{ box: [0, 0, 40, 20], text: "[[PERSON_1]]" }]),
    );
    const sent = JSON.stringify([a, b, c]);
    expect(sent.match(/painted \d/g)).toEqual(["painted 1", "painted 2", "painted 3", "painted 4"]);
    expect(sent.replaceAll(link, "")).not.toContain("Anna");
    expect(sent).toContain('"detail":"high"');
  });

  test("follows scan_roles, but the image always loses its metadata", async () => {
    const painted = mockServices();
    const request = anthropic([imageBlock("Anna")]);
    request.messages[0].role = "assistant";
    const result = await run(request, anthropicExtractor);

    expect(painted).toEqual([{ image: "Anna", words: [] }]);
    expect(result.request.messages[0].content).toEqual([imageBlock("painted 1", "image/png")]);
  });

  test("stops the request when an image cannot be masked", async () => {
    const request = anthropic([imageBlock("Anna")]);
    mockServices({ readStatus: 422 });
    expect(run(request, anthropicExtractor)).rejects.toBeInstanceOf(HTTPException);
    mockServices({ readStatus: 500 });
    expect(run(request, anthropicExtractor)).rejects.toBeInstanceOf(PrivacyPipelineDetectionError);
    mockServices({ paintStatus: 500 });
    expect(run(request, anthropicExtractor)).rejects.toBeInstanceOf(PrivacyPipelineDetectionError);
  });

  test("leaves images alone without the service", async () => {
    mockServices();
    const request = anthropic([imageBlock("Anna")]);
    const { request: sent } = await processPrivacyPipeline(
      request,
      getConfig(),
      anthropicExtractor,
    );
    expect(sent).toEqual(request);
  });
});
