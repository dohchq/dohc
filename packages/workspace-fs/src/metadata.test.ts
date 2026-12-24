import { describe, expect, it } from "vitest";
import { isTextMediaType } from "./metadata";
import textMediaCases from "../text-media-cases.json";

describe("workspace filesystem metadata", () => {
  // The engine's `is_text_media_type` reads the same cases, so the two rules
  // cannot drift apart.
  it.each(textMediaCases)(
    "routes $path ($mediaType) to text: $text",
    ({ mediaType, path, text }) => {
      expect(isTextMediaType(mediaType, path)).toBe(text);
    },
  );
});
