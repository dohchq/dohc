import { describe, expect, it } from "vitest";
import { conditionFormula, conditionRows, reachPlaces } from "./automationDraft";

describe("Only if as rows", () => {
  it("writes rows as one expression and reads that expression back as the same rows", () => {
    const rows = [
      { field: "Status", operator: "is" as const, value: "Done" },
      { field: "Finished on", operator: "is-not" as const, value: null },
      { field: "Tags", operator: "contains" as const, value: "urgent" },
      { field: "Points", operator: "is" as const, value: 3 },
    ];
    const expression = conditionFormula(rows);
    expect(expression).toBe(
      'record.Status == "Done" && record["Finished on"] != null && contains(record.Tags, "urgent") && record.Points == 3',
    );
    expect(conditionRows(expression)).toEqual(rows);
  });
});

it("keeps chat recipients and nested record steps at their runtime reach indices", () => {
  const set = { kind: "set" as const, values: [], records: null, operation: null };
  expect(
    reachPlaces([
      { kind: "post", text: "Hi", group: "Trip" },
      {
        kind: "if",
        if: "true",
        do: [
          {
            kind: "notify",
            text: "Hi",
            to: [
              { kind: "literal", value: "ana" },
              { kind: "formula", expression: "Owner" },
              { kind: "literal", value: "ana" },
            ],
          },
          set,
        ],
        otherwise: [set],
      },
      set,
    ]),
  ).toEqual([[0], [1, 2, 3, 4], [5]]);
});
