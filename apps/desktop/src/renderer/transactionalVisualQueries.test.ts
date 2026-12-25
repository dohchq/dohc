import { expect, it } from "vitest";
import { parseGroups, visualRecord } from "./transactionalVisualQueries";

it("rejects incomplete or duplicate group responses and preserves scalar record identities", () => {
  expect(() => parseGroups({ rows: [], nextCursor: null }, "f")).toThrow();
  expect(() =>
    parseGroups({ groupBy: "f", groups: ["a", "a"], nextGroupCursor: null }, "f"),
  ).toThrow();
  expect(
    parseGroups({ groupBy: "f", groups: [null, 1, "1"], nextGroupCursor: { value: "1" } }, "f"),
  ).toEqual({ values: [null, 1, "1"], next: { value: "1" } });
  expect(visualRecord({ id: 1, version: 1, values: {} }, []).id).not.toEqual(
    visualRecord({ id: "1", version: 1, values: {} }, []).id,
  );
});
