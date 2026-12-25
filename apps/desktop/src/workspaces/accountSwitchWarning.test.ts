import { join } from "node:path";
import { expect, it } from "vitest";
import { accountSwitchWarning } from "./accountSwitchWarning";

const warn = (names: string[], { unchecked = false, unsaved = 0, unreadable = false } = {}) =>
  accountSwitchWarning({
    workspaces: names.map((name) => join("/homes", name)),
    unchecked,
    unsaved,
    unreadable,
  });

it("asks nothing when the sign-in removes nothing", () => {
  expect(warn([])).toBeNull();
});

it("says which copies go and that they may be the last ones", () => {
  const { confirm, detail } = warn(["Shop"])!;
  expect(confirm).toBe("Sign in and remove");
  expect(detail).toContain("The workspace Shop has Collection copies");
  expect(detail).toContain("these may be the last copies");
  expect(detail).not.toMatch(/unsaved|every workspace/);
});

it("adds the changes that never reached their server", () => {
  const { detail } = warn(["Shop", "Home"], { unsaved: 1 })!;
  expect(detail).toContain("The workspaces Shop and Home have");
  expect(detail).toContain(
    "1 unsaved Collection change from another sign-in can be removed for good too",
  );
});

it("names three workspaces and counts the rest", () => {
  expect(warn(["A", "B", "C", "D", "E"])!.detail).toContain("workspaces A, B, C, and 2 more have");
});

it("still asks when dohc couldn't look everywhere", () => {
  expect(warn([], { unchecked: true })!.detail).toMatch(/^dohc couldn't check every workspace/);
  expect(warn(["Shop"], { unchecked: true })!.detail).toContain("so there may be more.");
});

it("asks before removing a file of changes it can't read", () => {
  expect(warn([], { unreadable: true })!.detail).toBe(
    "This computer also has a file of unsaved Collection changes that dohc can't read. Signing in removes it.",
  );
});

it("keeps to the unsaved changes when there are no copies", () => {
  const { title, detail } = warn([], { unsaved: 2 })!;
  expect(title).toBe("Discard unsaved Collection changes?");
  expect(detail).toContain("2 unsaved Collection changes");
  expect(detail).not.toContain("last copies");
});
