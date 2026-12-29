/**
 * Masks text inside images.
 *
 * A separate service reads the text of an image and paints over words. What to mask is decided
 * here: the text goes through the same pipeline as the text of the message it belongs to.
 */

import { HTTPException } from "hono/http-exception";
import { HEALTH_CHECK_TIMEOUT_MS } from "../constants/timeouts";
import type { PlaceholderContext } from "./context";
import type { RequestExtractor, TextSpan } from "./types";

export interface ImageServiceConfig {
  image_masker_url?: string;
  /** Seconds, 0 for no limit */
  detector_timeout: number;
}

interface EncodedImage {
  mediaType: string;
  data: string;
}

/** A word in the text of an image, and its left, top, right and bottom edge in pixels. */
interface Word {
  start: number;
  end: number;
  box: [number, number, number, number];
}

interface LocatedImage extends EncodedImage {
  /** Index of the message or input item */
  item: number;
  role: string;
}

export interface ReadImage extends LocatedImage {
  text: string;
  words: Word[];
  /** The text after masking */
  maskedText: string;
}

interface Repaint {
  box: Word["box"];
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roleOf(value: Record<string, unknown>): string | undefined {
  if (typeof value.role === "string") return value.role;
  if (typeof value.type !== "string") return undefined;
  return value.type === "tool_result" || value.type.endsWith("_output") ? "tool" : undefined;
}

type RewriteImage = (image: EncodedImage, role: string) => EncodedImage;

/** Rewrites Anthropic `image` blocks and data URLs in OpenAI `image_url` fields. */
function mapImages<T>(value: T, rewrite: RewriteImage, parentRole = "user"): T {
  if (Array.isArray(value)) return value.map((item) => mapImages(item, rewrite, parentRole)) as T;
  if (!isRecord(value)) return value;
  const role = roleOf(value) ?? parentRole;

  const { source } = value;
  if (value.type === "image" && isRecord(source) && source.type === "base64") {
    const image = { mediaType: String(source.media_type), data: String(source.data) };
    const { mediaType, data } = rewrite(image, role);
    return { ...value, source: { ...source, media_type: mediaType, data } };
  }

  const mapUrl = (url: unknown): unknown => {
    const [, type, encoded] = /^data:([^;,]*)[^,]*,(.*)$/is.exec(String(url)) ?? [];
    if (encoded === undefined) return url;
    const { mediaType, data } = rewrite({ mediaType: type, data: encoded }, role);
    return `data:${mediaType};base64,${data}`;
  };
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (key !== "image_url") return [key, mapImages(item, rewrite, role)];
      // Responses holds the address itself, Chat Completions an object with `url`.
      return [key, isRecord(item) ? { ...item, url: mapUrl(item.url) } : mapUrl(item)];
    }),
  ) as T;
}

function mapRequestImages<T>(request: T, rewrite: (image: LocatedImage) => EncodedImage): T {
  if (!isRecord(request)) return request;
  const result: Record<string, unknown> = { ...request };
  for (const field of ["messages", "input"]) {
    const items = result[field];
    if (!Array.isArray(items)) continue;
    result[field] = items.map((value, item) =>
      mapImages(value, (image, role) => rewrite({ ...image, item, role })),
    );
  }
  return result as T;
}

async function callService<T>(
  config: ImageServiceConfig,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const { image_masker_url, detector_timeout } = config;
  const response = await fetch(`${image_masker_url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: detector_timeout > 0 ? AbortSignal.timeout(detector_timeout * 1000) : undefined,
  });
  if (response.status === 422) {
    // Sending the request again does not help, so the client is told why.
    throw new HTTPException(400, {
      message: "PasteGuard cannot read an image in this request, so the request was not sent.",
    });
  }
  if (!response.ok) throw new Error(`Image service error: ${response.status}`);
  return (await response.json()) as T;
}

/** Reads the text of every image in the request. Images that are only linked are left alone. */
export async function readImages(
  request: unknown,
  config: ImageServiceConfig,
): Promise<ReadImage[]> {
  if (!config.image_masker_url) return [];
  const images: LocatedImage[] = [];
  mapRequestImages(request, (image) => {
    images.push(image);
    return image;
  });

  const read: ReadImage[] = [];
  for (const image of images) {
    const { text, words } = await callService<{ text: string; words: Word[] }>(config, "/read", {
      image: image.data,
    });
    read.push({ ...image, text, words, maskedText: text });
  }
  return read;
}

/** Adds the texts of the images to those of the request, so that both are masked in the same way. */
export function withImageTexts<TRequest, TResponse>(
  extractor: RequestExtractor<TRequest, TResponse>,
  images: ReadImage[],
): RequestExtractor<TRequest, TResponse> {
  if (images.length === 0) return extractor;
  const spans = images.map((_, i) => `images[${i}]`);

  return {
    ...extractor,
    extractTexts(request) {
      const texts = extractor.extractTexts(request);
      const items = texts.map(({ path }) => {
        const item = /^(?:messages|input)\[(\d+)\]/.exec(path)?.[1];
        return item === undefined ? undefined : Number(item);
      });
      const result: TextSpan[] = [...texts];
      // Placeholders are numbered in this order. An image stands behind the texts of its message, so
      // that later messages do not change its numbers, and with them what the provider has cached.
      for (let i = images.length - 1; i >= 0; i--) {
        const { maskedText, item, role } = images[i];
        const last = items.findLastIndex((other) => other !== undefined && other <= item);
        const span = { text: maskedText, path: spans[i], messageIndex: item, partIndex: -1, role };
        result.splice(last + 1, 0, span);
      }
      return result;
    },
    applyMasked(request, maskedSpans) {
      for (const { path, maskedText } of maskedSpans) {
        const index = spans.indexOf(path);
        if (index !== -1) images[index].maskedText = maskedText;
      }
      return extractor.applyMasked(
        request,
        maskedSpans.filter(({ path }) => !spans.includes(path)),
      );
    },
  };
}

interface Replacement {
  start: number;
  end: number;
  placeholder: string;
}

/** Finds which parts of the text were replaced. Throws if the two texts do not fit together. */
function findReplacements(image: ReadImage, mapping: Map<string, string>): Replacement[] {
  const { text, maskedText } = image;
  const found: Replacement[] = [];
  let at = 0;
  for (const part of maskedText.split(/(\[\[[^[\]]+\]\])/)) {
    const value = mapping.get(part);
    if (value !== undefined && text.startsWith(value, at)) {
      found.push({ start: at, end: at + value.length, placeholder: part });
      at += value.length;
    } else if (text.startsWith(part, at)) {
      at += part.length;
    } else {
      throw new Error("The masked text of an image does not match its original");
    }
  }
  if (at !== text.length) throw new Error("The masked text of an image is incomplete");
  return found;
}

/** The words to paint over. Neighbors that share a replacement become one. */
function repaintsOf(image: ReadImage, mapping: Map<string, string>): Repaint[] {
  const { text, words } = image;
  const replacements = findReplacements(image, mapping);
  const repaints: Array<Repaint & { end: number }> = [];

  for (const word of words) {
    const touching = replacements.filter((r) => r.start < word.end && r.end > word.start);
    if (touching.length === 0) continue;

    // The placeholder is written once, where the replaced value begins.
    let label = "";
    let at = word.start;
    for (const { start, end, placeholder } of touching) {
      if (start >= word.start) label += text.slice(at, start) + placeholder;
      at = Math.min(end, word.end);
    }
    label += text.slice(at, word.end);

    const previous = repaints.at(-1);
    const continues = previous && touching[0].start < previous.end;
    if (continues && !text.slice(previous.end, word.start).includes("\n")) {
      const [left, top, right, bottom] = previous.box;
      const box = word.box;
      previous.box = [
        Math.min(left, box[0]),
        Math.min(top, box[1]),
        Math.max(right, box[2]),
        Math.max(bottom, box[3]),
      ];
      previous.text += label;
      previous.end = word.end;
    } else {
      repaints.push({ box: word.box, text: label, end: word.end });
    }
  }
  return repaints.map(({ box, text: label }) => ({ box, text: label }));
}

/** Replaces the images of the request by versions that show the masked text. */
export async function paintImages<TRequest>(
  request: TRequest,
  images: ReadImage[],
  contexts: Array<PlaceholderContext | undefined>,
  config: ImageServiceConfig,
): Promise<TRequest> {
  if (images.length === 0) return request;
  const mapping = new Map(contexts.flatMap((context) => Object.entries(context?.mapping ?? {})));

  const painted: EncodedImage[] = [];
  for (const image of images) {
    // Also without anything to paint: the new file has no metadata, such as the place of a photo.
    const { image: data, media_type } = await callService<{ image: string; media_type: string }>(
      config,
      "/paint",
      { image: image.data, words: repaintsOf(image, mapping) },
    );
    painted.push({ mediaType: media_type, data });
  }
  let next = 0;
  return mapRequestImages(request, () => painted[next++]);
}

export async function isImageServiceHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}
