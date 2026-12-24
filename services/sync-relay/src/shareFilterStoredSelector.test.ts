import { expect, it } from "vitest";
import { parseStoredAnyShareSelectorJson } from "./shareFilter";

it("refuses a stored share that names a secret file", () => {
  const stored = (path: string) => JSON.stringify({ paths: [path], versionId: null });
  expect(parseStoredAnyShareSelectorJson(stored("notes/plan.md"))).toEqual({
    paths: ["notes/plan.md"],
    versionId: null,
  });
  // Accepted selectors are remembered. A refused one must be refused again.
  expect(parseStoredAnyShareSelectorJson(stored("notes/.env"))).toBeNull();
  expect(parseStoredAnyShareSelectorJson(stored("notes/.env"))).toBeNull();
});
