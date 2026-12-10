import { describe, expect, it } from "vitest";
import type { AccessFacts } from "../workbench/accessReason";
import { pathAllows, type ShareWindow } from "./pathAllows";

const OWN_WINDOW: ShareWindow = { shareView: false };
const SHARE_READ: ShareWindow = { shareView: true, shareViewWritable: false };
const SHARE_EDIT: ShareWindow = { shareView: true, shareViewWritable: true };
const WINDOWS = [OWN_WINDOW, SHARE_READ, SHARE_EDIT, { shareView: true }];
const MOUNTED_PATHS = [
  "shared-with-me/sam/plan.md",
  "Shared-With-Me/sam/plan.md",
  "shared-with-me\\sam\\plan.md",
  "shared-with-me",
];
const OWN_PATHS = ["notes/plan.md", "shared-with-mee/plan.md", "notes/shared-with-me/plan.md"];

describe("pathAllows", () => {
  it("allows everything for the workspace's own files in its own window", () => {
    for (const path of OWN_PATHS)
      expect(pathAllows(OWN_WINDOW, path)).toEqual({
        received: false,
        mounted: false,
        editable: true,
        shareable: true,
        undoable: true,
      });
  });

  it("reads a mount under shared-with-me/ as received and never editable, in any window", () => {
    for (const window of WINDOWS)
      for (const path of MOUNTED_PATHS) {
        const allows = pathAllows(window, path);
        expect(allows).toMatchObject({ received: true, mounted: true, editable: false });
        expect(allows.shareable || allows.undoable).toBe(false);
      }
  });

  it("follows a share view's level for its own paths, and offers no Share or Undo", () => {
    for (const path of OWN_PATHS) {
      expect(pathAllows(SHARE_EDIT, path)).toMatchObject({ received: true, editable: true });
      expect(pathAllows(SHARE_READ, path)).toMatchObject({ received: true, editable: false });
      // About knows no level: a share view reads as not editable.
      expect(pathAllows({ shareView: true }, path).editable).toBe(false);
      for (const window of [SHARE_EDIT, SHARE_READ]) {
        const allows = pathAllows(window, path);
        expect(allows.mounted || allows.shareable || allows.undoable).toBe(false);
      }
    }
  });

  it("gives equal answers as the same frozen object", () => {
    for (const window of WINDOWS) {
      expect(pathAllows({ ...window }, "a.md")).toBe(pathAllows(window, "b/c.md"));
      expect(Object.isFrozen(pathAllows(window, "a.md"))).toBe(true);
    }
  });

  it("takes About's access facts as the window", () => {
    const facts: AccessFacts = { cloud: "checking", shareView: true };
    expect(pathAllows(facts, "notes/plan.md").received).toBe(true);
  });
});
