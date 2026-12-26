import { expect, it } from "vitest";
import { openConflictId } from "./ConflictReviewDialog";

it("stays on the chosen file when its question comes back under a new id", () => {
  const [note, film] = [
    { conflictId: "a", path: "note.md" },
    { conflictId: "b", path: "film.mov" },
  ];
  expect(openConflictId([note, film], undefined)).toBe("a");
  expect(openConflictId([note, film], film)).toBe("b");
  expect(openConflictId([note, { ...film, conflictId: "c" }], film)).toBe("c");
  expect(openConflictId([note], film)).toBe("a");
  expect(openConflictId([note, film], null)).toBeNull();
});
