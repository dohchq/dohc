import { expect, it } from "vitest";
import { normalizeShareLabel, shareSenderLabel } from "./shareLabels";
it("strips controls and bidi overrides without breaking names or joined emoji", () => {
  expect(normalizeShareLabel(" \tAna\u202e\n ")).toBe("Ana");
  expect(normalizeShareLabel("👩‍💻 می‌روم")).toBe("👩‍💻 می‌روم");
  expect(Array.from(normalizeShareLabel("😀".repeat(200))!)).toHaveLength(160);
});

it("keeps email alongside names, including long names and existing relay labels", () => {
  expect(shareSenderLabel("IT Security", "owner@example.test")).toBe(
    "IT Security (owner@example.test)",
  );
  expect(shareSenderLabel("Ana (ana@example.test)", "ana@example.test")).toBe(
    "Ana (ana@example.test)",
  );
  expect(shareSenderLabel("x".repeat(400), "owner@example.test")).toMatch(
    / \(owner@example\.test\)$/,
  );
  expect(shareSenderLabel(null, "owner@example.test")).toBe("owner@example.test");
});
