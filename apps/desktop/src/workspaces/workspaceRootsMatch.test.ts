import { realpathSync } from "node:fs";
import { expect, it } from "vitest";
import { createTestScratch } from "./testTemp";
import { canonicalWorkspaceRoot } from "./createWorkspaceFolder";
import { workspaceRootForOperation, workspaceRootsMatch } from "./workspaceRootsMatch";

it("keeps roots differing only in letter case distinct on every platform", () => {
  const prefix = process.platform === "win32" ? "C:/work/" : "/work/";
  expect(workspaceRootsMatch(`${prefix}Trip`, `${prefix}trip`)).toBe(false);
  expect(workspaceRootsMatch(`${prefix}trip`, `${prefix}Trip`)).toBe(false);
});

it("refuses a different folder before selecting an operation root", async () => {
  const folder = await createTestScratch("operation-root-");
  const other = await createTestScratch("other-operation-root-");
  expect(() =>
    workspaceRootForOperation(realpathSync.native(folder), canonicalWorkspaceRoot(other)),
  ).toThrow("This workspace changed while this ran. Try again.");
});
