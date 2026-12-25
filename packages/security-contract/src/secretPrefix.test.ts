import { describe, expect, it } from "vitest";
import { likelySecretPrefix, SECRET_PREFIXES } from "./secretPrefix";

const body = "A1b2C3d4E5f6G7h8I9j0_-xyz";

describe("likelySecretPrefix", () => {
  it.each(SECRET_PREFIXES)("finds %s and returns only the prefix", (prefix) => {
    const found = likelySecretPrefix(`token = ${prefix}${body}\n`);
    expect(found).toBe(prefix);
    expect(found).not.toContain(body);
  });
});
