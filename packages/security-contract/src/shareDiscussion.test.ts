import { describe, expect, it } from "vitest";
import {
  normalizeShareDiscussionBody,
  normalizeShareDiscussionDisplayName,
} from "./shareDiscussion";

const overRawByteBoundary = "\u1100\u1161\u11a8".repeat(889);

describe("share discussion bodies", () => {
  it.each([
    {
      label: "exactly 2,000 emoji and 8,000 raw bytes",
      input: "😀".repeat(2_000),
      expected: "😀".repeat(2_000),
    },
    {
      label: "2,001 normalized code points",
      input: "a".repeat(2_001),
      expected: null,
    },
    {
      label: "8,001 decomposed raw bytes despite a short NFC form",
      input: overRawByteBoundary,
      expected: null,
    },
  ])("normalizes or rejects $label", ({ input, expected }) => {
    expect(normalizeShareDiscussionBody(input)).toBe(expected);
  });
});

describe("share discussion display names", () => {
  it.each([
    {
      label: "bidi-control removal",
      input: "A\u061c\u200e\u200f\u202a\u202e\u2066\u2069da",
      expected: { ok: true, value: "Ada" },
    },
    {
      label: "41 astral code points",
      input: "😀".repeat(41),
      expected: { ok: false, reason: "too-long" },
    },
  ])("normalizes or rejects $label", ({ input, expected }) => {
    expect(normalizeShareDiscussionDisplayName(input)).toEqual(expected);
  });
});
