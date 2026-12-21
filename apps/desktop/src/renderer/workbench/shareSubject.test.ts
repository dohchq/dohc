import { expect, it } from "vitest";
import type { AccessShareRow } from "@dohc/workspace-contracts/access";
import { shareSubject } from "./shareSubject";

const CANVAS = "canvas-57c81b99-8a8c-49d0-a531-a3add98e1659";
const row = (paths: string[], subjectName: string | null) =>
  ({ selector: { paths, versionId: null }, subjectName, status: "active" }) as AccessShareRow;

it("names a shared canvas by its own name, not its folder", () => {
  expect(shareSubject(row([CANVAS], "Print fair"))).toMatchObject({
    name: "Print fair",
    folder: null,
    title: "Print fair",
  });
  // Before its name arrives, the folder is all there is.
  expect(shareSubject(row([CANVAS], null)).name).toBe(CANVAS);
  // A file keeps its own name.
  expect(shareSubject(row(["docs/plan.md"], "Plan"))).toMatchObject({
    name: "plan.md",
    folder: "docs/",
  });
});
