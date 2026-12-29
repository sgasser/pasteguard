/**
 * OpenAI request extractor for format-agnostic masking
 *
 * Extracts text content from OpenAI-format requests and responses,
 * enabling the core masking service to work without knowledge of
 * the specific request structure.
 *
 * For OpenAI, system prompts are regular messages with role "system",
 * so no special handling is needed.
 */

import { type PlaceholderContext, restorePlaceholders } from "../../masking/context";
import type { OpenAIRequest, OpenAIResponse } from "../../providers/openai/types";
import type { OpenAIContentPart } from "../../utils/content";
import type { Span } from "../conflict-resolver";
import type { MaskedSpan, RequestExtractor, TextSpan } from "../types";
import { isDescription, mapTexts } from "./map-texts";

function unmaskContent(
  content: OpenAIResponse["choices"][number]["message"]["content"],
  context: PlaceholderContext,
  formatValue?: (original: string) => string,
) {
  if (typeof content === "string") {
    return restorePlaceholders(content, context, formatValue);
  }

  if (Array.isArray(content)) {
    return content.map((part: OpenAIContentPart) => {
      if (part.type === "text" && typeof part.text === "string") {
        return {
          ...part,
          text: restorePlaceholders(part.text, context, formatValue),
        };
      }

      return part;
    });
  }

  return content;
}

function unmaskToolCalls(
  toolCalls: unknown[],
  context: PlaceholderContext,
  formatValue?: (original: string) => string,
): unknown[] {
  return toolCalls.map((toolCall) => {
    if (typeof toolCall !== "object" || toolCall === null || !("function" in toolCall)) {
      return toolCall;
    }

    return { ...toolCall, function: unmaskFunctionCall(toolCall.function, context, formatValue) };
  });
}

function unmaskFunctionCall(
  functionCall: unknown,
  context: PlaceholderContext,
  formatValue?: (original: string) => string,
): unknown {
  if (
    typeof functionCall !== "object" ||
    functionCall === null ||
    !("arguments" in functionCall) ||
    typeof functionCall.arguments !== "string"
  ) {
    return functionCall;
  }

  return {
    ...functionCall,
    arguments: restorePlaceholders(functionCall.arguments, context, (original) =>
      JSON.stringify(formatValue ? formatValue(original) : original).slice(1, -1),
    ),
  };
}

interface KnownValueReplacement {
  original: string;
  serializedPlaceholder: string;
}

interface ReplacementMatch extends KnownValueReplacement {
  start: number;
  end: number;
}

function knownValueReplacements(
  contexts: readonly (PlaceholderContext | undefined)[],
): KnownValueReplacement[] {
  const originals = new Set<string>();
  const replacements: KnownValueReplacement[] = [];

  for (const context of contexts) {
    if (!context) continue;
    for (const [placeholder, original] of Object.entries(context.mapping)) {
      const serializedPlaceholder = JSON.stringify(placeholder).slice(1, -1);
      // A placeholder stands for itself, so a value inside its name, such as a type, stays untouched.
      for (const value of [original, placeholder]) {
        if (value.length === 0 || originals.has(value)) continue;
        originals.add(value);
        replacements.push({ original: value, serializedPlaceholder });
      }
    }
  }

  return replacements.sort((a, b) => b.original.length - a.original.length);
}

function findJsonStringEnd(serialized: string, start: number): number {
  let index = start + 1;
  while (index < serialized.length) {
    if (serialized[index] === '"') return index;
    if (serialized[index] === "\\") index++;
    index++;
  }
  return -1;
}

function decodeJsonStringToken(
  token: string,
): { decoded: string; rawBoundaries: number[] } | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(token);
  } catch {
    return undefined;
  }
  if (typeof decoded !== "string") return undefined;

  const rawBoundaries = [1];
  let rawIndex = 1;
  while (rawIndex < token.length - 1) {
    if (token[rawIndex] === "\\") {
      rawIndex += token[rawIndex + 1] === "u" ? 6 : 2;
    } else {
      rawIndex++;
    }
    rawBoundaries.push(rawIndex);
  }

  return rawBoundaries.length === decoded.length + 1 ? { decoded, rawBoundaries } : undefined;
}

function findReplacementMatches(
  decoded: string,
  replacements: KnownValueReplacement[],
): ReplacementMatch[] {
  const candidates: ReplacementMatch[] = [];

  for (const replacement of replacements) {
    let start = decoded.indexOf(replacement.original);
    while (start !== -1) {
      candidates.push({
        ...replacement,
        start,
        end: start + replacement.original.length,
      });
      start = decoded.indexOf(replacement.original, start + 1);
    }
  }

  candidates.sort((a, b) => b.original.length - a.original.length || a.start - b.start);

  const selected: ReplacementMatch[] = [];
  for (const candidate of candidates) {
    if (selected.some((match) => candidate.start < match.end && match.start < candidate.end)) {
      continue;
    }
    selected.push(candidate);
  }

  return selected.sort((a, b) => a.start - b.start);
}

function remaskJsonStringToken(token: string, replacements: KnownValueReplacement[]): string {
  const decodedToken = decodeJsonStringToken(token);
  if (!decodedToken) return token;

  const matches = findReplacementMatches(decodedToken.decoded, replacements);
  if (matches.length === 0) return token;

  const parts: string[] = [];
  let rawIndex = 0;
  for (const match of matches) {
    const rawStart = decodedToken.rawBoundaries[match.start];
    const rawEnd = decodedToken.rawBoundaries[match.end];
    parts.push(token.slice(rawIndex, rawStart), match.serializedPlaceholder);
    rawIndex = rawEnd;
  }
  parts.push(token.slice(rawIndex));
  return parts.join("");
}

function isJsonWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\n" || character === "\r";
}

function findJsonNumberEnd(serialized: string, start: number): number {
  const previous = serialized[start - 1];
  if (
    start > 0 &&
    previous !== "[" &&
    previous !== "," &&
    previous !== ":" &&
    !isJsonWhitespace(previous)
  ) {
    return -1;
  }

  const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(serialized.slice(start));
  if (!match) return -1;

  const end = start + match[0].length;
  const next = serialized[end];
  return end === serialized.length ||
    next === "," ||
    next === "]" ||
    next === "}" ||
    isJsonWhitespace(next)
    ? end
    : -1;
}

function remaskSerializedJsonValues(
  serialized: string,
  replacements: KnownValueReplacement[],
): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let scanIndex = 0;

  while (scanIndex < serialized.length) {
    const character = serialized[scanIndex];
    if (character !== '"') {
      const numberEnd =
        character === "-" || (character >= "0" && character <= "9")
          ? findJsonNumberEnd(serialized, scanIndex)
          : -1;
      if (numberEnd !== -1) {
        const token = serialized.slice(scanIndex, numberEnd);
        const replacement = replacements.find(({ original }) => original === token);
        if (replacement) {
          parts.push(
            serialized.slice(copyFrom, scanIndex),
            `"${replacement.serializedPlaceholder}"`,
          );
          copyFrom = numberEnd;
        }
        scanIndex = numberEnd;
        continue;
      }
      scanIndex++;
      continue;
    }

    const end = findJsonStringEnd(serialized, scanIndex);
    if (end === -1) {
      const closedToken = `${serialized.slice(scanIndex)}"`;
      const remasked = remaskJsonStringToken(closedToken, replacements);
      if (remasked !== closedToken) {
        parts.push(serialized.slice(copyFrom, scanIndex), remasked.slice(0, -1));
        copyFrom = serialized.length;
      }
      break;
    }

    const token = serialized.slice(scanIndex, end + 1);
    const remasked = remaskJsonStringToken(token, replacements);
    if (remasked !== token) {
      parts.push(serialized.slice(copyFrom, scanIndex), remasked);
      copyFrom = end + 1;
    }
    scanIndex = end + 1;
  }

  if (parts.length === 0) return serialized;
  parts.push(serialized.slice(copyFrom));
  return parts.join("");
}

interface ArgumentLeaf {
  start: number;
  end: number;
  text: string;
}

/**
 * String and number value leaves of serialized tool-call arguments, in
 * document order, or undefined when the arguments are not valid JSON.
 * Scanning the serialized bytes instead would let a `\uXXXX` escape split
 * a secret so only its prefix matches (weakening the known-value remask),
 * and replacing a numeric token with a bare placeholder would produce
 * invalid JSON. Decoded leaves avoid both: masking sees the real value,
 * and applyMasked re-serializes the masked leaf as a JSON string.
 * Object keys are not leaves, matching the Anthropic tool_use walk.
 */
function argumentLeaves(serialized: string, includeKeys = false): ArgumentLeaf[] | undefined {
  try {
    JSON.parse(serialized);
  } catch {
    return undefined;
  }

  const leaves: ArgumentLeaf[] = [];
  let index = 0;
  while (index < serialized.length) {
    const character = serialized[index];
    if (character === '"') {
      const end = findJsonStringEnd(serialized, index);
      if (end === -1) return undefined;
      let next = end + 1;
      while (isJsonWhitespace(serialized[next])) next++;
      if (includeKeys || serialized[next] !== ":") {
        const decoded = decodeJsonStringToken(serialized.slice(index, end + 1));
        if (decoded?.decoded) {
          leaves.push({ start: index, end: end + 1, text: decoded.decoded });
        }
      }
      index = end + 1;
      continue;
    }
    if (character === "-" || (character >= "0" && character <= "9")) {
      const end = findJsonNumberEnd(serialized, index);
      if (end !== -1) {
        leaves.push({ start: index, end, text: serialized.slice(index, end) });
        index = end;
        continue;
      }
    }
    index++;
  }
  return leaves;
}

/**
 * Masks what the findings cover in each string and number of serialized JSON, so that it stays valid.
 *
 * @param items - Findings without overlaps
 * @param mask - Returns the placeholder for a decoded text; `isPart` tells that the finding covers other keys or values too
 * @returns undefined when the text is not JSON
 */
export function maskSerializedJson<T extends Span>(
  serialized: string,
  items: T[],
  mask: (text: string, item: T, isPart: boolean) => string,
): string | undefined {
  const tokens = argumentLeaves(serialized, true);
  if (!tokens) return undefined;

  const sorted = [...items].sort((a, b) => a.start - b.start);
  let next = 0;
  let result = "";
  let copyFrom = 0;
  for (const { start, end } of tokens) {
    while (sorted[next]?.end <= start) next++;
    if (!(sorted[next]?.start < end)) continue;

    // A number with a placeholder has to become a string.
    const isString = serialized[start] === '"';
    const string = isString ? serialized.slice(start, end) : `"${serialized.slice(start, end)}"`;
    const offset = isString ? start : start - 1;
    const { decoded, rawBoundaries: boundaries } = decodeJsonStringToken(string)!;
    let boundary = 0;
    let masked = "";
    let maskedTo = 0;
    for (let i = next; sorted[i]?.start < end; i++) {
      const item = sorted[i];
      const lastEnd = boundary;
      while (boundaries[boundary] < item.start - offset) boundary++;
      // A letter whose escape is found only in part belongs to the finding, a line break does not.
      if (item.start > start && boundaries[boundary] > item.start - offset) {
        const before = decoded.slice(Math.max(lastEnd, boundary - 2), boundary);
        boundary -= /\p{L}$/u.exec(before)?.[0].length ?? 0;
      }
      const first = boundary;
      while (boundaries[boundary + 1] <= item.end - offset) boundary++;
      if (boundary === first) continue;
      const isPart = [serialized.slice(item.start, start), serialized.slice(end, item.end)].some(
        (outside) => /[^\s[\]{}:,]/.test(outside),
      );
      const placeholder = mask(decoded.slice(first, boundary), item, isPart);
      masked += string.slice(maskedTo, boundaries[first]) + placeholder;
      maskedTo = boundaries[boundary];
    }
    if (maskedTo === 0) continue;
    result += serialized.slice(copyFrom, start) + masked + string.slice(maskedTo);
    copyFrom = end;
  }
  return result + serialized.slice(copyFrom);
}

/**
 * Decodes the `\uXXXX` escapes of one string token whose character can
 * stand unescaped. Escapes are consumed one at a time, left to right:
 * an escape that must stay escaped (control character, quote, backslash,
 * lone surrogate) is copied verbatim without swallowing an adjacent
 * escape, and a `\\` pair is consumed as an escaped backslash so a
 * following `uXXXX` stays literal text instead of decoding.
 */
function decodeSafeStringToken(token: string): string {
  const contentEnd = token.length - 1;
  const hex4At = (start: number): number | undefined => {
    if (start + 4 > contentEnd) return undefined;
    const hex = token.slice(start, start + 4);
    return /^[0-9a-fA-F]{4}$/.test(hex) ? Number.parseInt(hex, 16) : undefined;
  };

  let decoded = '"';
  let index = 1;
  while (index < contentEnd) {
    if (token[index] !== "\\") {
      decoded += token[index];
      index++;
      continue;
    }
    const code = token[index + 1] === "u" ? hex4At(index + 2) : undefined;
    if (code === undefined) {
      decoded += token.slice(index, Math.min(index + 2, contentEnd));
      index += 2;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low =
        token[index + 6] === "\\" && token[index + 7] === "u" ? hex4At(index + 8) : undefined;
      if (low !== undefined && low >= 0xdc00 && low <= 0xdfff) {
        decoded += String.fromCharCode(code, low);
        index += 12;
        continue;
      }
    }
    const safe =
      code >= 0x20 && code !== 0x22 && code !== 0x5c && !(code >= 0xd800 && code <= 0xdfff);
    decoded += safe ? String.fromCharCode(code) : token.slice(index, index + 6);
    index += 6;
  }
  return `${decoded}"`;
}

/**
 * For arguments that are not valid JSON there are no leaves to scan, so
 * the raw text is scanned as before — but with `\uXXXX` escapes inside
 * string tokens decoded where the character can stand unescaped, so an
 * escape cannot split a secret into a matchable prefix plus a leaking
 * suffix. The decoded form is semantically the same JSON string content.
 */
function decodeSafeUnicodeEscapes(serialized: string): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let index = 0;
  while (index < serialized.length) {
    if (serialized[index] !== '"') {
      index++;
      continue;
    }
    const end = findJsonStringEnd(serialized, index);
    if (end === -1) {
      // Arguments cut off inside a string still hide a secret behind an escape.
      const decoded = decodeSafeStringToken(`${serialized.slice(index)}"`).slice(0, -1);
      return parts.join("") + serialized.slice(copyFrom, index) + decoded;
    }
    const token = serialized.slice(index, end + 1);
    const decoded = decodeSafeStringToken(token);
    if (decoded !== token) {
      parts.push(serialized.slice(copyFrom, index), decoded);
      copyFrom = end + 1;
    }
    index = end + 1;
  }
  if (parts.length === 0) return serialized;
  parts.push(serialized.slice(copyFrom));
  return parts.join("");
}

/** Quotes placeholders that masking left as bare tokens outside strings. */
function quoteBarePlaceholders(serialized: string): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let index = 0;
  while (index < serialized.length) {
    if (serialized[index] === '"') {
      const end = findJsonStringEnd(serialized, index);
      if (end === -1) break;
      index = end + 1;
      continue;
    }
    const match = /^\[\[[A-Z][A-Z0-9_]*_\d+\]\]/.exec(serialized.slice(index));
    if (match) {
      // A masked negative number leaves "-[[X]]"; quoting only the
      // placeholder would give -"[[X]]", still invalid JSON. Keep the
      // sign inside the quoted placeholder.
      const sign =
        serialized[index - 1] === "-" && /[:[,\s]/.test(serialized[index - 2] ?? ":") ? "-" : "";
      parts.push(serialized.slice(copyFrom, index - sign.length), `"${sign}${match[0]}"`);
      index += match[0].length;
      copyFrom = index;
      continue;
    }
    index++;
  }
  if (parts.length === 0) return serialized;
  parts.push(serialized.slice(copyFrom));
  return parts.join("");
}

export function maskedArguments(
  original: string,
  basePath: string,
  maskedByPath: Map<string, string>,
): string | undefined {
  const leaves = argumentLeaves(original);
  if (!leaves) {
    const masked = maskedByPath.get(basePath);
    // Unchanged scans keep the original bytes, escapes included.
    if (masked === undefined || masked === decodeSafeUnicodeEscapes(original)) return undefined;
    return quoteBarePlaceholders(masked);
  }
  const parts: string[] = [];
  let copyFrom = 0;
  let changed = false;
  leaves.forEach((leaf, leafIdx) => {
    const masked = maskedByPath.get(`${basePath}#${leafIdx}`);
    // Re-serializing an unchanged leaf would turn a number into a
    // string and rewrite the escapes of an untouched string.
    if (masked === undefined || masked === leaf.text) return;
    parts.push(original.slice(copyFrom, leaf.start), JSON.stringify(masked));
    copyFrom = leaf.end;
    changed = true;
  });
  if (!changed) {
    // Responses scans arguments as one raw span (so known values can be
    // extended across it); quoting bare placeholders keeps a masked
    // numeric value such as {"card":[[CREDIT_CARD_1]]} valid JSON.
    const masked = maskedByPath.get(basePath);
    if (masked === undefined || masked === original) return undefined;
    return quoteBarePlaceholders(masked);
  }
  parts.push(original.slice(copyFrom));
  return parts.join("");
}

export function remaskOpenAIToolCallArguments(
  request: OpenAIRequest,
  contexts: readonly (PlaceholderContext | undefined)[],
): OpenAIRequest {
  const replacements = knownValueReplacements(contexts);

  if (replacements.length === 0) return request;

  const remaskCall = (functionCall: unknown): unknown => {
    if (
      typeof functionCall !== "object" ||
      functionCall === null ||
      !("arguments" in functionCall) ||
      typeof functionCall.arguments !== "string"
    ) {
      return functionCall;
    }
    const remasked = remaskSerializedJsonValues(functionCall.arguments, replacements);
    return remasked === functionCall.arguments
      ? functionCall
      : { ...functionCall, arguments: remasked };
  };

  let requestChanged = false;
  const messages = request.messages.map((message) => {
    if (message.role !== "assistant") return message;

    let messageChanged = false;
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((toolCall) => {
          if (typeof toolCall !== "object" || toolCall === null || !("function" in toolCall)) {
            return toolCall;
          }
          const remasked = remaskCall(toolCall.function);
          if (remasked === toolCall.function) return toolCall;
          messageChanged = true;
          return { ...toolCall, function: remasked };
        })
      : undefined;
    const functionCall = remaskCall(message.function_call);
    if (functionCall !== message.function_call) messageChanged = true;

    if (!messageChanged) return message;
    requestChanged = true;
    return {
      ...message,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(functionCall ? { function_call: functionCall } : {}),
    };
  });

  return requestChanged ? { ...request, messages } : request;
}

/** Appends to a leading system or developer message, or adds a system message when there is none. */
export function appendOpenAISystemText(request: OpenAIRequest, text: string): OpenAIRequest {
  const [first, ...rest] = request.messages;
  if (first.role !== "system" && first.role !== "developer") {
    return { ...request, messages: [{ role: "system", content: text }, ...request.messages] };
  }

  const content = Array.isArray(first.content)
    ? [...first.content, { type: "text", text }]
    : [first.content, text].filter(Boolean).join("\n\n");
  return { ...request, messages: [{ ...first, content }, ...rest] };
}

/** Tool definitions; `functions` is the older form. */
const TOOL_FIELDS = ["tools", "functions"] as const;

/**
 * OpenAI request extractor
 *
 * Handles both string content and multimodal array content.
 * System prompts are just messages with role "system".
 */
export const openaiExtractor: RequestExtractor<OpenAIRequest, OpenAIResponse> = {
  extractTexts(request: OpenAIRequest): TextSpan[] {
    const spans: TextSpan[] = [];

    // Descriptions of tools and of their parameters
    for (const field of TOOL_FIELDS) {
      const addText = (text: string, path: string) => {
        spans.push({ text, path, messageIndex: -1, partIndex: spans.length, role: "system" });
        return text;
      };
      mapTexts(request[field], isDescription, addText, field);
    }

    for (let msgIdx = 0; msgIdx < request.messages.length; msgIdx++) {
      const msg = request.messages[msgIdx];

      if (typeof msg.content === "string") {
        spans.push({
          text: msg.content,
          path: `messages[${msgIdx}].content`,
          messageIndex: msgIdx,
          partIndex: 0,
          role: msg.role,
        });
      }

      if (Array.isArray(msg.content)) {
        for (let partIdx = 0; partIdx < msg.content.length; partIdx++) {
          const part = msg.content[partIdx] as OpenAIContentPart;
          if (part.type === "text" && typeof part.text === "string") {
            spans.push({
              text: part.text,
              path: `messages[${msgIdx}].content[${partIdx}].text`,
              messageIndex: msgIdx,
              partIndex: partIdx,
              role: msg.role,
            });
          }
        }
      }

      // Replayed tool-call arguments are forwarded to the provider like
      // any other history. Remasking only restores placeholders for
      // values already known from this request, so a value that appears
      // first (or only) in the arguments would leak unscanned. Scan them
      // under the tool role, as the Responses extractor scans
      // function_call arguments.
      const pushArgumentSpans = (
        argumentsText: string,
        basePath: string,
        partIndex: number,
        nestedPartIndex?: number,
      ) => {
        const leaves = argumentLeaves(argumentsText);
        if (!leaves) {
          spans.push({
            text: decodeSafeUnicodeEscapes(argumentsText),
            path: basePath,
            messageIndex: msgIdx,
            partIndex,
            nestedPartIndex,
            role: "tool",
          });
          return;
        }
        leaves.forEach((leaf, leafIdx) => {
          spans.push({
            text: leaf.text,
            path: `${basePath}#${leafIdx}`,
            messageIndex: msgIdx,
            partIndex,
            nestedPartIndex,
            role: "tool",
            isToolInput: true,
          });
        });
      };
      const toolCalls = (msg as { tool_calls?: unknown }).tool_calls;
      if (Array.isArray(toolCalls)) {
        toolCalls.forEach((toolCall, toolIdx) => {
          const fn = (toolCall as { function?: { arguments?: unknown } })?.function;
          if (typeof fn?.arguments === "string" && fn.arguments) {
            pushArgumentSpans(
              fn.arguments,
              `messages[${msgIdx}].tool_calls[${toolIdx}].function.arguments`,
              -1,
              toolIdx,
            );
          }
        });
      }
      const legacy = (msg as { function_call?: { arguments?: unknown } }).function_call;
      if (typeof legacy?.arguments === "string" && legacy.arguments) {
        pushArgumentSpans(legacy.arguments, `messages[${msgIdx}].function_call.arguments`, -2);
      }
    }

    return spans;
  },

  applyMasked(request: OpenAIRequest, maskedSpans: MaskedSpan[]): OpenAIRequest {
    const lookup = new Map<string, string>();
    const maskedByPath = new Map<string, string>();
    for (const span of maskedSpans) {
      lookup.set(
        `${span.messageIndex}:${span.partIndex}:${span.nestedPartIndex ?? ""}`,
        span.maskedText,
      );
      maskedByPath.set(span.path, span.maskedText);
    }

    const maskedMessages = request.messages.map((msg, msgIdx) => {
      let maskedMsg = msg;
      if (typeof msg.content === "string") {
        const masked = lookup.get(`${msgIdx}:0:`);
        if (masked !== undefined) maskedMsg = { ...maskedMsg, content: masked };
      } else if (Array.isArray(msg.content)) {
        const transformedContent = msg.content.map((part: OpenAIContentPart, partIdx: number) => {
          const masked = lookup.get(`${msgIdx}:${partIdx}:`);
          if (part.type === "text" && masked !== undefined) {
            return { ...part, text: masked };
          }
          return part;
        });
        maskedMsg = { ...maskedMsg, content: transformedContent };
      }

      const toolCalls = (msg as { tool_calls?: unknown }).tool_calls;
      if (Array.isArray(toolCalls)) {
        const maskedToolCalls = toolCalls.map((toolCall, toolIdx) => {
          const fn = (toolCall as { function?: Record<string, unknown> })?.function;
          if (!fn || typeof fn.arguments !== "string") return toolCall;
          const masked = maskedArguments(
            fn.arguments,
            `messages[${msgIdx}].tool_calls[${toolIdx}].function.arguments`,
            maskedByPath,
          );
          if (masked === undefined) return toolCall;
          return { ...toolCall, function: { ...fn, arguments: masked } };
        });
        maskedMsg = { ...maskedMsg, tool_calls: maskedToolCalls };
      }
      const legacy = (msg as { function_call?: Record<string, unknown> }).function_call;
      if (legacy && typeof legacy.arguments === "string") {
        const legacyMasked = maskedArguments(
          legacy.arguments,
          `messages[${msgIdx}].function_call.arguments`,
          maskedByPath,
        );
        if (legacyMasked !== undefined) {
          maskedMsg = {
            ...maskedMsg,
            function_call: { ...legacy, arguments: legacyMasked },
          };
        }
      }
      return maskedMsg;
    });

    const masked: OpenAIRequest = { ...request, messages: maskedMessages };
    for (const field of TOOL_FIELDS) {
      if (!request[field]) continue;
      const maskText = (text: string, path: string) => maskedByPath.get(path) ?? text;
      masked[field] = mapTexts(request[field], isDescription, maskText, field);
    }
    return masked;
  },

  unmaskResponse(
    response: OpenAIResponse,
    context: PlaceholderContext,
    formatValue?: (original: string) => string,
  ): OpenAIResponse {
    return {
      ...response,
      choices: response.choices.map((choice) => {
        const toolCalls = choice.message.tool_calls;

        return {
          ...choice,
          message: {
            ...choice.message,
            content: unmaskContent(choice.message.content, context, formatValue),
            ...(Array.isArray(toolCalls)
              ? { tool_calls: unmaskToolCalls(toolCalls, context, formatValue) }
              : {}),
            ...(choice.message.function_call
              ? {
                  function_call: unmaskFunctionCall(
                    choice.message.function_call,
                    context,
                    formatValue,
                  ),
                }
              : {}),
          },
        };
      }),
    };
  },
};
