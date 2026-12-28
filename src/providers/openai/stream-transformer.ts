import type { MaskingConfig } from "../../config";
import type { PlaceholderContext } from "../../masking/context";
import { createRestoreFormatter } from "../../masking/restore-policy";
import { StreamRestorer } from "../../masking/stream-restorer";
import type { OpenAIContentPart } from "../../utils/content";

type EventMetadata = Record<string, unknown>;

const SYNTHETIC_EVENT_METADATA_KEYS = [
  "id",
  "object",
  "created",
  "model",
  "system_fingerprint",
  "service_tier",
] as const;

// The deprecated function_call shares the tool-call channels under an index no tool call uses.
const FUNCTION_CALL_INDEX = -1;

interface ToolArgumentChannel {
  choiceIndex: number;
  toolCallIndex: number;
  metadata: EventMetadata;
  restorer: StreamRestorer;
}

interface FlushedArgumentChannel {
  channel: ToolArgumentChannel;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Whether an event carries something for the client besides its text: tool
 * calls, role, finish_reason, usage, a function call or extra choices. Such
 * events must go out even while their text part is still buffered.
 */
function hasForwardablePayload(event: Record<string, unknown>): boolean {
  if (isRecord(event.usage) && Object.keys(event.usage).length > 0) return true;
  if (!Array.isArray(event.choices)) return false;
  if (event.choices.length > 1) return true;

  return event.choices.some((choiceValue) => {
    if (!isRecord(choiceValue)) return false;
    if (choiceValue.finish_reason !== null && choiceValue.finish_reason !== undefined) return true;

    const delta = choiceValue.delta;
    if (!isRecord(delta)) return false;
    if (typeof delta.role === "string" && delta.role !== "") return true;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
    if (isRecord(delta.function_call) && Object.keys(delta.function_call).length > 0) return true;

    return false;
  });
}

function getSyntheticEventMetadata(event: Record<string, unknown>): EventMetadata {
  const metadata: EventMetadata = {};
  for (const key of SYNTHETIC_EVENT_METADATA_KEYS) {
    if (key in event) metadata[key] = event[key];
  }
  return metadata;
}

export function createUnmaskingStream(
  source: ReadableStream<Uint8Array>,
  piiContext: PlaceholderContext | undefined,
  config: MaskingConfig,
  secretsContext?: PlaceholderContext,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let lineBuffer = "";
  // One buffer per choice: with n > 1 the choices stream interleaved, and a
  // placeholder split across two events must not be glued to another choice's text.
  const contentRestorers = new Map<number, StreamRestorer>();
  const getContentRestorer = (choiceIndex: number): StreamRestorer => {
    let restorer = contentRestorers.get(choiceIndex);
    if (!restorer) {
      restorer = new StreamRestorer({ piiContext, secretsContext, config });
      contentRestorers.set(choiceIndex, restorer);
    }
    return restorer;
  };
  const argumentChannelsByPosition = new Map<string, ToolArgumentChannel>();
  const formatValue = createRestoreFormatter(config);
  const formatArgumentValue = (original: string) =>
    JSON.stringify(formatValue ? formatValue(original) : original).slice(1, -1);
  const formatArgumentContext = (context: PlaceholderContext | undefined) =>
    context
      ? {
          ...context,
          mapping: Object.fromEntries(
            Object.entries(context.mapping).map(([placeholder, original]) => [
              placeholder,
              formatArgumentValue(original),
            ]),
          ),
        }
      : undefined;
  const argumentPiiContext = formatArgumentContext(piiContext);
  const argumentSecretsContext = formatArgumentContext(secretsContext);
  const argumentConfig = { ...config, show_markers: false };

  function getArgumentChannel(
    choiceIndex: number,
    toolCallIndex: number,
    metadata: EventMetadata,
  ): ToolArgumentChannel {
    const positionKey = `${choiceIndex}:${toolCallIndex}`;
    let channel = argumentChannelsByPosition.get(positionKey);

    if (!channel) {
      channel = {
        choiceIndex,
        toolCallIndex,
        metadata,
        restorer: new StreamRestorer({
          piiContext: argumentPiiContext,
          secretsContext: argumentSecretsContext,
          config: argumentConfig,
        }),
      };
      argumentChannelsByPosition.set(positionKey, channel);
    } else {
      channel.metadata = metadata;
    }

    return channel;
  }

  function restoreToolArguments(event: Record<string, unknown>): boolean {
    let restoredArguments = false;
    if (!Array.isArray(event.choices)) return restoredArguments;

    const metadata = getSyntheticEventMetadata(event);
    event.choices = event.choices.map((choiceValue) => {
      if (
        !isRecord(choiceValue) ||
        !isRecord(choiceValue.delta) ||
        typeof choiceValue.index !== "number"
      ) {
        return choiceValue;
      }

      const choiceIndex = choiceValue.index;
      const finishing =
        choiceValue.finish_reason !== null && choiceValue.finish_reason !== undefined;
      const { tool_calls, function_call } = choiceValue.delta;
      let calls: unknown[] = [
        ...(Array.isArray(tool_calls) ? tool_calls : []),
        ...(isRecord(function_call)
          ? [{ index: FUNCTION_CALL_INDEX, function: function_call }]
          : []),
      ].map((toolCallValue) => {
        if (
          !isRecord(toolCallValue) ||
          typeof toolCallValue.index !== "number" ||
          !isRecord(toolCallValue.function) ||
          typeof toolCallValue.function.arguments !== "string"
        ) {
          return toolCallValue;
        }

        restoredArguments = true;
        const channel = getArgumentChannel(choiceIndex, toolCallValue.index, metadata);
        let restored = channel.restorer.restoreChunk(toolCallValue.function.arguments);
        if (finishing) restored += channel.restorer.flush();

        return {
          ...toolCallValue,
          function: { ...toolCallValue.function, arguments: restored },
        };
      });

      if (finishing) {
        const flushedChannels = takeFlushedArgumentChannels(choiceIndex);
        if (flushedChannels.length > 0) {
          restoredArguments = true;
          calls = mergeFlushedArguments(calls, flushedChannels);
        }
      }

      if (calls.length === 0) return choiceValue;

      return {
        ...choiceValue,
        delta: { ...choiceValue.delta, ...toCallFields(calls) },
      };
    });

    return restoredArguments;
  }

  function toCallFields(calls: unknown[]): Record<string, unknown> {
    const isFunctionCall = (call: unknown) => isRecord(call) && call.index === FUNCTION_CALL_INDEX;
    const functionCall = calls.find(isFunctionCall) as Record<string, unknown> | undefined;
    const toolCalls = calls.filter((call) => !isFunctionCall(call));
    return {
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(functionCall ? { function_call: functionCall.function } : {}),
    };
  }

  function takeFlushedArgumentChannels(choiceIndex?: number): FlushedArgumentChannel[] {
    const flushedChannels: FlushedArgumentChannel[] = [];

    for (const channel of argumentChannelsByPosition.values()) {
      if (choiceIndex !== undefined && channel.choiceIndex !== choiceIndex) continue;
      const text = channel.restorer.flush();
      if (text) flushedChannels.push({ channel, text });
    }

    return flushedChannels;
  }

  function mergeFlushedArguments(
    toolCalls: unknown[],
    flushedChannels: FlushedArgumentChannel[],
  ): unknown[] {
    const merged = [...toolCalls];

    for (const { channel, text } of flushedChannels) {
      const existingIndex = merged.findIndex(
        (toolCall) => isRecord(toolCall) && toolCall.index === channel.toolCallIndex,
      );

      if (existingIndex === -1) {
        merged.push({
          index: channel.toolCallIndex,
          function: { arguments: text },
        });
        continue;
      }

      const toolCall = merged[existingIndex] as Record<string, unknown>;
      const functionCall = isRecord(toolCall.function) ? toolCall.function : {};
      const argumentsPrefix =
        typeof functionCall.arguments === "string" ? functionCall.arguments : "";
      merged[existingIndex] = {
        ...toolCall,
        function: { ...functionCall, arguments: argumentsPrefix + text },
      };
    }

    return merged;
  }

  return new ReadableStream({
    async start(controller) {
      const reader = source.getReader();
      let terminated = false;

      function enqueueEvent(event: Record<string, unknown>) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }

      function flushArgumentChannels() {
        for (const { channel, text } of takeFlushedArgumentChannels()) {
          enqueueEvent({
            ...channel.metadata,
            choices: [
              {
                index: channel.choiceIndex,
                delta: toCallFields([
                  { index: channel.toolCallIndex, function: { arguments: text } },
                ]),
                finish_reason: null,
              },
            ],
          });
        }
      }

      function flushContent() {
        for (const [choiceIndex, restorer] of contentRestorers) {
          const flushed = restorer.flush();

          if (flushed) {
            enqueueEvent({
              id: `flush-${Date.now()}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              choices: [
                {
                  index: choiceIndex,
                  delta: { content: flushed },
                  finish_reason: null,
                },
              ],
            });
          }
        }
      }

      // Restores the text content of every choice in place. `kept` is false when
      // all restored text is still held in a buffer, so the event carries nothing.
      function restoreContent(event: Record<string, unknown>): { touched: boolean; kept: boolean } {
        let touched = false;
        let kept = false;
        if (!Array.isArray(event.choices)) return { touched, kept };

        event.choices.forEach((choice: unknown, position: number) => {
          if (!isRecord(choice) || !isRecord(choice.delta)) return;
          const content = choice.delta.content;
          const choiceIndex = typeof choice.index === "number" ? choice.index : position;

          if (typeof content === "string" && content !== "") {
            const text = getContentRestorer(choiceIndex).restoreChunk(content);
            choice.delta.content = text;
            touched = true;
            kept ||= text !== "";
          } else if (Array.isArray(content)) {
            const restorer = getContentRestorer(choiceIndex);
            const processedContent = content.flatMap((part: OpenAIContentPart) => {
              if (part.type !== "text" || typeof part.text !== "string") {
                return [part];
              }

              const text = restorer.restoreChunk(part.text);

              if (!text) {
                return [];
              }

              return [{ ...part, text }];
            });

            choice.delta.content = processedContent;
            touched = true;
            kept ||= processedContent.length > 0;
          }
        });

        return { touched, kept };
      }

      function processLine(line: string) {
        if (terminated) return;

        const dataLine = line.endsWith("\r") ? line.slice(0, -1) : line;
        const data = dataLine.startsWith("data: ")
          ? dataLine.slice(6)
          : dataLine.startsWith("data:")
            ? dataLine.slice(5)
            : undefined;
        if (data !== undefined) {
          if (data === "[DONE]") {
            flushArgumentChannels();
            flushContent();
            terminated = true;
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            return;
          }

          try {
            const parsed = JSON.parse(data);
            const hasRestoredToolArguments = isRecord(parsed) && restoreToolArguments(parsed);
            const { touched, kept } = isRecord(parsed)
              ? restoreContent(parsed)
              : { touched: false, kept: false };

            if (touched) {
              if (kept || hasRestoredToolArguments || hasForwardablePayload(parsed))
                enqueueEvent(parsed);
            } else if (hasRestoredToolArguments) {
              enqueueEvent(parsed);
            } else {
              controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            }
          } catch {
            controller.enqueue(encoder.encode(`${line}\n`));
          }
        } else if (line.trim()) {
          controller.enqueue(encoder.encode(`${line}\n`));
        }
      }

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            lineBuffer += decoder.decode();

            if (lineBuffer) {
              processLine(lineBuffer);
              lineBuffer = "";
            }

            if (!terminated) {
              flushArgumentChannels();
              flushContent();
            }
            controller.close();
            break;
          }

          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() || "";

          for (const line of lines) {
            processLine(line);
            if (terminated) break;
          }

          if (terminated) {
            await reader.cancel().catch(() => undefined);
            controller.close();
            break;
          }
        }
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });
}
