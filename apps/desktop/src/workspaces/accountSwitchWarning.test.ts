import { join } from "node:path";
import { expect, it } from "vitest";
import { accountSwitchWarning } from "./accountSwitchWarning";

const roots = (...names: string[]) => names.map((name) => join("/homes", name));

it("asks nothing when the sign-in removes nothing", () => {
  expect(accountSwitchWarning({ workspaces: [], queued: 0 })).toBeNull();
});

it("says which copies go and that they may be the last ones", () => {
  const warning = accountSwitchWarning({ workspaces: roots("Shop"), queued: 0 })!;
  expect(warning.confirm).toBe("Sign in and remove");
  expect(warning.detail).toContain("Collection copies in Shop.");
  expect(warning.detail).toContain("these may be the last copies");
  expect(warning.detail).not.toContain("queued");
});

it("adds the changes that never reached the server", () => {
  const { detail } = accountSwitchWarning({ workspaces: roots("Shop", "Home"), queued: 1 })!;
  expect(detail).toContain("in Shop and Home.");
  expect(detail).toContain("1 queued offline Collection change would be removed too");
});

it("names three workspaces and counts the rest", () => {
  const { detail } = accountSwitchWarning({
    workspaces: roots("A", "B", "C", "D", "E"),
    queued: 0,
  })!;
  expect(detail).toContain("in A, B, C, and 2 more.");
});

it("keeps to the queued changes when there are no copies", () => {
  const warning = accountSwitchWarning({ workspaces: [], queued: 2 })!;
  expect(warning.title).toBe("Discard queued offline Collection changes?");
  expect(warning.detail).toContain("2 queued offline Collection changes");
});
