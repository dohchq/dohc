import { describe, expect, it } from "vitest";
import { deriveColumns } from "./columns";
import { makeSchema } from "./testSupport";

describe("deriveColumns", () => {
  it("follows the visibleFields order and drops unknown names", () => {
    const columns = deriveColumns(makeSchema(), ["status", "renamed-away", "title"]);
    expect(columns.map((field) => field.name)).toEqual(["status", "title"]);
  });
});
