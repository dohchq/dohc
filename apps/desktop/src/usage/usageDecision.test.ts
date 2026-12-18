import { expect, it } from "vitest";
import { queryUsage } from "@dohc/workspace-contracts/usage";
import { usageDecisionFixture } from "./usageDecision.fixture";

it("stops treating a zero as decision evidence when a day was Off or incomplete", () => {
  const snapshot = usageDecisionFixture();
  snapshot.days[0]!.complete = false;
  const result = queryUsage(snapshot, {
    from: "2026-09-08",
    through: "2026-10-07",
    pairs: [{ capabilityId: "file.kept.save", door: "renderer" }],
  })[0]!;
  expect(result).toMatchObject({ total: null, usedDays: null, coveredDays: 29 });
});

it("uses the build's real coverage and never presents an uncovered candidate as zero", () => {
  const snapshot = usageDecisionFixture();
  const rows = queryUsage(snapshot, {
    from: "2026-09-08",
    through: "2026-10-07",
    pairs: snapshot.coverage[0]!.pairs.filter((pair) => pair.status !== "covered").map(
      ({ capabilityId, door }) => ({ capabilityId, door }),
    ),
  });
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row).toMatchObject({ total: null, usedDays: null, coveredDays: 0 });
    expect(row.daily.every((day) => day.count === null && day.status === "uncovered")).toBe(true);
  }
});
