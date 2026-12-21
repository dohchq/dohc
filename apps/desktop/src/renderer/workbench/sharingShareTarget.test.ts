import { expect, it } from "vitest";
import type { AccessShareRow } from "@dohc/workspace-contracts/access";
import { shareTargetOf } from "./SharingView";

const ID = "57c81b99-8a8c-49d0-a531-a3add98e1659";
const row = (paths: string[], subjectName: string | null) =>
  ({ selector: { paths, versionId: null }, subjectName, status: "active" }) as AccessShareRow;

it("opens a shared canvas in the canvas's own Share sheet", () => {
  expect(shareTargetOf(row([`canvas-${ID}`], "Print fair"))).toEqual({
    kind: "paths",
    paths: [`canvas-${ID}`],
    label: "Print fair",
    canvas: { id: ID },
  });
  // A file, or a canvas file with others, shares as files.
  expect(shareTargetOf(row(["docs/plan.md"], "Plan"))).toEqual({
    kind: "paths",
    paths: ["docs/plan.md"],
  });
  expect(shareTargetOf(row([`canvas-${ID}`, "docs/plan.md"], null))).toEqual({
    kind: "paths",
    paths: [`canvas-${ID}`, "docs/plan.md"],
  });
  // A canvas share with no stored name still opens as the canvas.
  expect(shareTargetOf(row([`canvas-${ID}`], null))).toEqual({
    kind: "paths",
    paths: [`canvas-${ID}`],
    canvas: { id: ID },
  });
  // A canvas in another version opens no sheet, as any versioned path.
  expect(
    shareTargetOf({
      ...row([`canvas-${ID}`], "Print fair"),
      selector: { paths: [`canvas-${ID}`], versionId: "draft" },
    } as AccessShareRow),
  ).toBeNull();
});
