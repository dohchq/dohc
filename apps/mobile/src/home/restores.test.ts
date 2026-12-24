import { expect, it } from "vitest";
import type { DeletedFile } from "../server/deletedFiles";
import { afterRestores, beginRestore, type EndedRestore } from "./restores";

const row = (deleteMomentId: string, path: string, blocked?: DeletedFile["blocked"]) => ({
  path,
  objectId: `object-${deleteMomentId}`,
  deleteMomentId,
  deletedAtMs: 1,
  ...(blocked && { blocked }),
});
const ended = (
  deleteMomentId: string,
  path: string,
  outcome: EndedRestore["outcome"],
): EndedRestore => ({ workspaceId: "trip", deleteMomentId, path, outcome });

it("takes a restored page off the list and stops offering others that had its name", () => {
  const files = [
    row("second", "notes/Plan.md"),
    row("first", "notes/plan.md"),
    row("lost", "notes/plan.md", "restore-unavailable"),
    row("inside", "notes/plan.md/part.md"),
    row("other", "notes/other.md"),
    row("longer", "notes/plan.md2.md"),
  ];
  expect(afterRestores(files, [ended("second", "notes/Plan.md", "restored")])).toEqual([
    row("first", "notes/plan.md", "path-exists"),
    row("lost", "notes/plan.md", "restore-unavailable"),
    row("inside", "notes/plan.md/part.md", "path-exists"),
    row("other", "notes/other.md"),
    row("longer", "notes/plan.md2.md"),
  ]);
});

it("says why a refused page can't come back", () => {
  expect(
    afterRestores(
      [row("a", "a.md"), row("b", "b.md")],
      [ended("a", "a.md", "restore-unavailable")],
    ),
  ).toEqual([row("a", "a.md", "restore-unavailable"), row("b", "b.md")]);
});

it("restores a deletion once at a time, with the same request each time", () => {
  const undo = beginRestore("moment")!;
  expect(beginRestore("moment")).toBeNull();
  undo.end();
  expect(beginRestore("moment")?.requestId).toBe(undo.requestId);
});
