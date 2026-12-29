import { type PlaceholderContext, restorePlaceholders } from "../../masking/context";
import type { MaskedSpan, RequestExtractor, TextSpan } from "../types";
import { maskedArguments } from "./openai";

export type ResponsesRequest = {
  model?: string;
  instructions?: unknown;
  input?: unknown;
  stream?: boolean;
  [key: string]: unknown;
};

export type ResponsesResponse = Record<string, unknown>;

const CODEX_METADATA_KEY = "x-codex-turn-metadata";

const TEXT_KEYS = new Set([
  "arguments",
  // Tool-call payloads replayed in the input history carry free text too:
  // code_interpreter_call.code and its outputs' logs, shell commands,
  // web_search_call.action.query, file_search_call.queries and
  // apply_patch_call.operation.diff can all hold PII or secrets verbatim.
  "code",
  "command",
  "commands",
  "content",
  "delta",
  // Of tools and their parameters
  "description",
  "diff",
  "input",
  "input_text",
  "instructions",
  "logs",
  "output",
  "output_text",
  "queries",
  "query",
  "refusal",
  "stderr",
  "stdout",
  "text",
]);

interface LocatedString {
  path: Array<string | number>;
  value: string;
  role: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roleForText(path: Array<string | number>, inheritedRole?: string): string {
  if (path.includes("instructions") || path.at(-1) === "description") return "system";
  return inheritedRole ?? "user";
}

function inferRole(value: Record<string, unknown>, inheritedRole?: string): string | undefined {
  if (typeof value.role === "string") return value.role;
  if (value.type === "function_call_output" || value.type === "local_shell_call_output")
    return "tool";
  if (typeof value.type === "string" && value.type.startsWith("mcp_")) return "mcp";
  return inheritedRole;
}

function collectText(
  value: unknown,
  path: Array<string | number> = [],
  inheritedRole?: string,
  // True for the string items of an array held under a text key, e.g.
  // file_search_call.queries or a shell call's command list: the item's own
  // path ends in an index, so the key that marks it as text is its parent's.
  inTextArray = false,
  ancestorType?: string,
): LocatedString[] {
  if (typeof value === "string") {
    const key = path[path.length - 1];
    // Targeted payloads whose keys are not generic text keys:
    // web_search_call.action.url / .pattern, and the values of
    // local_shell_call.action.env (arbitrary variable names as keys).
    const targeted =
      (ancestorType === "web_search_call" && (key === "url" || key === "pattern")) ||
      ((ancestorType === "local_shell_call" || ancestorType === "shell_call") &&
        path[path.length - 2] === "env");
    if (inTextArray || targeted || (typeof key === "string" && TEXT_KEYS.has(key))) {
      return [{ path, value, role: roleForText(path, inheritedRole) }];
    }
    return [];
  }

  if (Array.isArray(value)) {
    const key = path[path.length - 1];
    const itemsAreText = inTextArray || (typeof key === "string" && TEXT_KEYS.has(key));
    return value.flatMap((item, index) =>
      collectText(item, [...path, index], inheritedRole, itemsAreText, ancestorType),
    );
  }

  if (isRecord(value)) {
    const role = inferRole(value, inheritedRole);
    // Keep the enclosing *_call type: nested action records carry their
    // own type ("exec", "search") which must not shadow it.
    const type =
      typeof value.type === "string" && value.type.endsWith("_call") ? value.type : ancestorType;
    return Object.entries(value).flatMap(([key, item]) =>
      collectText(item, [...path, key], role, false, type),
    );
  }

  return [];
}

function setAtPath<T>(value: T, path: Array<string | number>, nextValue: string): T {
  if (path.length === 0) return nextValue as T;

  const [head, ...tail] = path;

  if (Array.isArray(value)) {
    const copy = [...value];
    copy[head as number] = setAtPath(copy[head as number], tail, nextValue);
    return copy as T;
  }

  if (isRecord(value)) {
    return {
      ...value,
      [head]: setAtPath(value[head as string], tail, nextValue),
    } as T;
  }

  return value;
}

// Keys are arbitrary (a shell env name can hold "." or brackets), so the
// separators inside a key are escaped; without that, pathFromString would
// split one key into several and applyMasked would write the masked text
// to a nested copy, leaving the real value unmasked.
function escapePathSegment(segment: string): string {
  return segment.replace(/[\\.[\]]/g, "\\$&");
}

function pathToString(path: Array<string | number>): string {
  return path
    .map((part, index) =>
      typeof part === "number"
        ? `[${part}]`
        : index === 0
          ? escapePathSegment(part)
          : `.${escapePathSegment(part)}`,
    )
    .join("");
}

function pathFromString(path: string): Array<string | number> {
  const result: Array<string | number> = [];
  let segment = "";
  const flush = () => {
    if (segment) result.push(segment);
    segment = "";
  };
  for (let index = 0; index < path.length; index++) {
    const char = path[index];
    if (char === "\\" && index + 1 < path.length) {
      segment += path[++index];
    } else if (char === ".") {
      flush();
    } else if (char === "[") {
      const close = path.indexOf("]", index);
      const digits = close === -1 ? "" : path.slice(index + 1, close);
      if (/^\d+$/.test(digits)) {
        flush();
        result.push(Number(digits));
        index = close;
      } else {
        segment += char;
      }
    } else {
      segment += char;
    }
  }
  flush();
  return result;
}

function getAtPath(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const part of path) {
    if (Array.isArray(current) && typeof part === "number") {
      current = current[part];
    } else if (isRecord(current) && typeof part === "string") {
      current = current[part];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Whether the text belongs to an earlier tool call, such as function_call or custom_tool_call. */
function isInToolCall(request: ResponsesRequest, path: readonly (string | number)[]): boolean {
  if (path[0] !== "input") return false;
  const item = getAtPath(request, path.slice(0, 2));
  return isRecord(item) && typeof item.type === "string" && item.type.endsWith("_call");
}

export function isResponsesFunctionCallArguments(
  response: ResponsesResponse,
  path: string | readonly (string | number)[],
): boolean {
  const parts = typeof path === "string" ? pathFromString(path) : path;
  if (parts.at(-1) !== "arguments") return false;

  const parent = getAtPath(response, parts.slice(0, -1));
  return (
    isRecord(parent) &&
    (parent.type === "function_call" || parent.type === "response.function_call_arguments.done")
  );
}

export function restoreSerializedFunctionCallArguments(
  text: string,
  context: PlaceholderContext,
  formatValue?: (original: string) => string,
): string {
  try {
    JSON.parse(text);
  } catch {
    return text;
  }

  return restorePlaceholders(text, context, (original) => {
    const restored = formatValue ? formatValue(original) : original;
    return JSON.stringify(restored).slice(1, -1);
  });
}

/** Drops the folder and git remotes that Codex adds to its turn metadata inside a git repository. */
export function dropCodexWorkspaces(request: ResponsesRequest): ResponsesRequest {
  const { client_metadata } = request;
  if (!isRecord(client_metadata)) return request;
  const { [CODEX_METADATA_KEY]: turnMetadata, ...metadata } = client_metadata;
  if (typeof turnMetadata !== "string") return request;

  try {
    const { workspaces: _, ...rest } = JSON.parse(turnMetadata);
    metadata[CODEX_METADATA_KEY] = JSON.stringify(rest);
  } catch {
    // Metadata that is not JSON stays out, because its content is unknown.
  }
  return { ...request, client_metadata: metadata };
}

/** Appends to `instructions`; a value that is not text stays unchanged. */
export function appendResponsesInstructions(
  request: ResponsesRequest,
  text: string,
): ResponsesRequest {
  const { instructions } = request;
  if (instructions && typeof instructions !== "string") return request;
  return { ...request, instructions: [instructions, text].filter(Boolean).join("\n\n") };
}

export const responsesExtractor: RequestExtractor<ResponsesRequest, ResponsesResponse> = {
  extractTexts(request: ResponsesRequest): TextSpan[] {
    return collectText(request).map((item, index) => ({
      text: item.value,
      path: pathToString(item.path),
      messageIndex: index,
      partIndex: 0,
      role: item.role,
      ...(isInToolCall(request, item.path) && { isToolInput: true }),
      ...(isResponsesFunctionCallArguments(request, item.path) && { isSerializedJson: true }),
    }));
  },

  applyMasked(request: ResponsesRequest, maskedSpans: MaskedSpan[]): ResponsesRequest {
    const maskedByPath = new Map(maskedSpans.map((span) => [span.path, span.maskedText]));
    let result = request;
    const handledArguments = new Set<string>();
    for (const span of maskedSpans) {
      const leafMarker = span.path.lastIndexOf("#");
      const basePath = leafMarker === -1 ? span.path : span.path.slice(0, leafMarker);
      if (isResponsesFunctionCallArguments(request, basePath)) {
        if (handledArguments.has(basePath)) continue;
        handledArguments.add(basePath);
        const original = getAtPath(request, pathFromString(basePath));
        if (typeof original !== "string") continue;
        const masked = maskedArguments(original, basePath, maskedByPath);
        if (masked !== undefined) {
          result = setAtPath(result, pathFromString(basePath), masked);
        }
        continue;
      }
      result = setAtPath(result, pathFromString(span.path), span.maskedText);
    }
    return result;
  },

  unmaskResponse(
    response: ResponsesResponse,
    context: PlaceholderContext,
    formatValue?: (original: string) => string,
  ): ResponsesResponse {
    let result = response;
    for (const item of collectText(response)) {
      const restored = isResponsesFunctionCallArguments(response, item.path)
        ? restoreSerializedFunctionCallArguments(item.value, context, formatValue)
        : restorePlaceholders(item.value, context, formatValue);
      result = setAtPath(result, item.path, restored);
    }
    return result;
  },
};
