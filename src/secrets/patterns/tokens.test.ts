import { describe, expect, test } from "bun:test";
import { maskSecrets } from "../mask";
import { tokensDetector } from "./tokens";

describe("tokensDetector", () => {
  test("masks only the Bearer token suffix, keeping the prefix", () => {
    const token = "a".repeat(48);
    const text = `Authorization: Bearer ${token}`;
    const result = tokensDetector.detect(text, new Set(["BEARER_TOKEN"]));

    expect(result.detected).toBe(true);
    expect(result.locations).toHaveLength(1);
    const location = result.locations?.[0];
    expect(location && text.slice(location.start, location.end)).toBe(token);

    const masked = maskSecrets(text, result.locations ?? []);
    expect(masked.masked).toBe("Authorization: Bearer [[BEARER_TOKEN_1]]");
    expect(masked.context.mapping["[[BEARER_TOKEN_1]]"]).toBe(token);
  });
});
