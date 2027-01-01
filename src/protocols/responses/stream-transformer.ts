import type { MaskingConfig } from "../../config";
import type { PlaceholderContext } from "../../masking/context";
import { responsesExtractor } from "../../masking/extractors/responses";
import { createRestoreFormatter } from "../../masking/restore-policy";
import { restoreResponse } from "../../masking/restorer";
import { StreamRestorer } from "../../masking/stream-restorer";

// The fields that tell one delta stream apart from another: a message's text
// parts, a reasoning summary, a function call's arguments and so on. Some
// endpoints send a new item_id with every delta of the same item, so item_id
// only identifies the item when output_index is missing.
const CHANNEL_ID_KEYS = ["item_id", "output_index", "content_index", "summary_index"] as const;

// Done events that end every delta stream inside them, of any type.
const CONTAINER_DONE_TYPES = new Set([
  "response.content_part.done",
  "response.reasoning_summary_part.done",
  "response.output_item.done",
]);

type ChannelIds = Partial<Record<(typeof CHANNEL_ID_KEYS)[number], unknown>>;

// Text held back as a possible placeholder stays in its own delta stream: its
// frames wait until the placeholder completes or the stream ends, and the
// held text is appended to the last of them, before the stream's done event.
interface DeltaChannel {
  type: string;
  ids: ChannelIds;
  restorers: Map<string, StreamRestorer>;
  lastFrameByPath: Map<string, EventTimelineFrame>;
  pendingFrames: EventTimelineFrame[];
}

interface EventTimelineFrame {
  event: Record<string, unknown>;
  ready: boolean;
}

type TimelineFrame = EventTimelineFrame | { line: string; ready: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventIds(payload: Record<string, unknown>): ChannelIds {
  const ids: ChannelIds = {};
  for (const key of CHANNEL_ID_KEYS) {
    if (payload[key] !== undefined) ids[key] = payload[key];
  }
  return ids;
}

function channelIds(payload: Record<string, unknown>): ChannelIds {
  const ids = eventIds(payload);
  if ("output_index" in ids) delete ids.item_id;
  return ids;
}

// A done event that names fewer fields than its deltas, such as
// output_item.done without a content_index, ends all of them. The item is
// compared by output_index when both name it, otherwise by item_id.
function idsMatch(channel: ChannelIds, done: ChannelIds): boolean {
  const same = (key: (typeof CHANNEL_ID_KEYS)[number]) =>
    !(key in channel) || !(key in done) || channel[key] === done[key];
  const sameItem =
    "output_index" in channel && "output_index" in done ? same("output_index") : same("item_id");
  return sameItem && same("content_index") && same("summary_index");
}

export function createResponsesUnmaskingStream(
  stream: ReadableStream<Uint8Array>,
  piiContext: PlaceholderContext | undefined,
  maskingConfig: MaskingConfig,
  secretsContext?: PlaceholderContext,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let lineBuffer = "";
  let streamTerminated = false;
  const channels = new Map<string, DeltaChannel>();
  const timeline: TimelineFrame[] = [];
  const restoreFormatter = createRestoreFormatter(maskingConfig);
  const jsonStringFormatter = (original: string) => {
    const restored = restoreFormatter ? restoreFormatter(original) : original;
    return JSON.stringify(restored).slice(1, -1);
  };

  function createRestorer(type: string): StreamRestorer {
    return new StreamRestorer({
      piiContext,
      secretsContext,
      config: maskingConfig,
      // Function arguments are serialized JSON, so restored values need JSON escapes.
      ...(type === "response.function_call_arguments.delta" && {
        formatValue: jsonStringFormatter,
      }),
    });
  }

  function releaseChannel(key: string, channel: DeltaChannel): void {
    channels.delete(key);
    for (const [path, restorer] of channel.restorers) {
      const held = restorer.flush();
      const frame = channel.lastFrameByPath.get(path);
      if (!held || !frame) continue;

      const span = responsesExtractor
        .extractTexts({ delta: frame.event.delta })
        .find((candidate) => candidate.path === path);
      if (!span) continue;
      frame.event = responsesExtractor.applyMasked(frame.event, [
        { ...span, maskedText: `${span.text}${held}` },
      ]);
    }
    for (const frame of channel.pendingFrames) frame.ready = true;
  }

  function releaseChannels(matches: (channel: DeltaChannel) => boolean): void {
    for (const [key, channel] of channels) {
      if (matches(channel)) releaseChannel(key, channel);
    }
  }

  function releaseAllChannels(): void {
    releaseChannels(() => true);
  }

  function releaseChannelsBefore(payload: Record<string, unknown>): void {
    const type = typeof payload.type === "string" ? payload.type : "";
    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed"
    ) {
      releaseAllChannels();
      return;
    }
    if (!type.endsWith(".done")) return;

    if (CONTAINER_DONE_TYPES.has(type)) {
      const ids =
        type === "response.output_item.done" && isRecord(payload.item)
          ? eventIds({ item_id: payload.item.id, output_index: payload.output_index })
          : eventIds(payload);
      releaseChannels((channel) => idsMatch(channel.ids, ids));
      return;
    }

    const deltaType = `${type.slice(0, -".done".length)}.delta`;
    const ids = eventIds(payload);
    releaseChannels((channel) => channel.type === deltaType && idsMatch(channel.ids, ids));
  }

  function enqueueEvent(event: Record<string, unknown>, ready = true): EventTimelineFrame {
    const frame = { event, ready };
    timeline.push(frame);
    return frame;
  }

  function enqueueLine(line: string): void {
    timeline.push({ line, ready: true });
  }

  function drainTimeline(): string {
    let output = "";
    while (timeline[0]?.ready) {
      const frame = timeline.shift()!;
      output += `${"event" in frame ? `data: ${JSON.stringify(frame.event)}` : frame.line}\n`;
    }
    return output;
  }

  // Only a delta continues in the next event; every other field arrives complete.
  function enqueueDelta(payload: Record<string, unknown>): void {
    const type = typeof payload.type === "string" ? payload.type : "";
    const ids = channelIds(payload);
    const key = JSON.stringify([type, ids]);
    const channel: DeltaChannel = channels.get(key) ?? {
      type,
      ids,
      restorers: new Map(),
      lastFrameByPath: new Map(),
      pendingFrames: [],
    };

    const spans = responsesExtractor.extractTexts({ delta: payload.delta });
    const event = responsesExtractor.applyMasked(
      payload,
      spans.map((span) => {
        let restorer = channel.restorers.get(span.path);
        if (!restorer) {
          restorer = createRestorer(type);
          channel.restorers.set(span.path, restorer);
        }
        return { ...span, maskedText: restorer.restoreChunk(span.text) };
      }),
    );

    const hasPending = [...channel.restorers.values()].some((restorer) => restorer.hasPending());
    const frame = enqueueEvent(event, !hasPending);

    if (hasPending) {
      channel.pendingFrames.push(frame);
      for (const span of spans) channel.lastFrameByPath.set(span.path, frame);
      channels.set(key, channel);
    } else {
      for (const pendingFrame of channel.pendingFrames) pendingFrame.ready = true;
      channels.delete(key);
    }
  }

  function enqueuePayload(payload: Record<string, unknown>): void {
    if ("delta" in payload) {
      enqueueDelta(payload);
      return;
    }

    releaseChannelsBefore(payload);
    enqueueEvent(
      restoreResponse(payload, responsesExtractor, maskingConfig, {
        piiContext,
        secretsContext,
      }),
    );
  }

  function processLine(line: string): string {
    if (streamTerminated) return "";

    if (!line.startsWith("data: ")) {
      enqueueLine(line);
      return drainTimeline();
    }

    const data = line.slice(6);
    if (data === "[DONE]") {
      streamTerminated = true;
      releaseAllChannels();
      enqueueLine("data: [DONE]");
      enqueueLine("");
      return drainTimeline();
    }

    try {
      const payload = JSON.parse(data) as unknown;
      if (!isRecord(payload)) {
        enqueueEvent(payload as Record<string, unknown>);
      } else {
        enqueuePayload(payload);
      }
    } catch {
      enqueueLine(line);
    }

    return drainTimeline();
  }

  return new ReadableStream({
    async start(controller) {
      const reader = stream.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() ?? "";

          let output = "";
          for (const line of lines) {
            output += processLine(line);
            if (streamTerminated) break;
          }

          if (output) {
            controller.enqueue(encoder.encode(output));
          }

          if (streamTerminated) {
            try {
              await reader.cancel();
            } catch {
              // Cancellation cannot replace an already completed terminal response.
            }
            break;
          }
        }

        lineBuffer += decoder.decode();
        let finalOutput = lineBuffer ? processLine(lineBuffer) : "";
        lineBuffer = "";

        releaseAllChannels();
        finalOutput += drainTimeline();

        if (finalOutput) {
          controller.enqueue(encoder.encode(finalOutput));
        }

        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });
}
