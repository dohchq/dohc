import { expect, it } from "vitest";
import { mergeQuestionBox } from "./privateCopies";

it("asks with the files it would change, and cancels unless a person chooses to merge", () => {
  const box = mergeQuestionBox({
    name: "checkout",
    workspace: { workspaceId: "ws-1", name: "Shop" },
    folder: "/copies/checkout",
    changes: [
      { path: "b.md", from: "a.md", change: "moved" },
      ...Array.from({ length: 16 }, (_, i) => ({ path: `${i}.md`, change: "deleted" as const })),
    ],
  });
  expect(box.message).toBe("Merge “checkout” into Shop?");
  expect(box.detail).toContain("Move a.md to b.md\nDelete 0.md\n");
  expect(box.detail).toContain("Delete 13.md\nand 2 files more.");
  expect(box.detail).toContain("/copies/checkout");
  expect(box).toMatchObject({ buttons: ["Merge 17 files", "Cancel"], defaultId: 1, cancelId: 1 });
});
