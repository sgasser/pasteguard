/** Values that have to arrive as they are: types, names, ids, settings and addresses the provider opens. */
const FIXED_KEYS = new Set(["type", "name", "tool_name", "file_id", "media_type", "ttl", "url"]);

/** Free text of a tool definition. Its other values are names and settings. */
export const isDescription = (key: string) => key === "description";

/** Any text of a document or a search result, also in fields added later. */
export const isContentText = (key: string) => !FIXED_KEYS.has(key);

/**
 * Rewrites the texts anywhere inside a value and returns a copy. `isText` decides by the name of the
 * field, for list items by that of the list. Encoded files are left alone.
 */
export function mapTexts<T>(
  value: T,
  isText: (key: string) => boolean,
  rewrite: (text: string, path: string) => string,
  path: string,
  field = "",
): T {
  if (typeof value === "string")
    return (value && isText(field) ? rewrite(value, path) : value) as T;
  if (Array.isArray(value)) {
    return value.map((item, i) => mapTexts(item, isText, rewrite, `${path}[${i}]`, field)) as T;
  }
  if (value === null || typeof value !== "object" || ("type" in value && value.type === "base64")) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      // A parameter can have a dot in its name.
      const itemPath = `${path}.${key.replace(/[\\.[\]]/g, "\\$&")}`;
      return [key, mapTexts(item, isText, rewrite, itemPath, key)];
    }),
  ) as T;
}
