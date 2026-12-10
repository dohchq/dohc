import { describe, expect, it } from "vitest";
import type { AccountState } from "../server/account";
import { createPageTimings, timingOwner } from "./pageTimings";

const owner = timingOwner({ origin: "https://dohc.example.com", userId: "u-1" });

describe("page open timings", () => {
  it("shows one sign-in's opens only to it, and drops them when another sign-in opens a page", () => {
    const timings = createPageTimings(() => 0);
    const next = timingOwner({ origin: "https://dohc.example.com", userId: "u-2" });
    timings.open("Salary review", owner);
    expect(timings.opens(next)).toEqual([]);
    timings.open("Packing list", next);
    expect(timings.opens(next).map((open) => open.name)).toEqual(["Packing list"]);
    expect(timings.opens(owner)).toEqual([]);
  });

  it("forgets the opens when their sign-in ends, and keeps them while it lasts", () => {
    const timings = createPageTimings(() => 0);
    let state = {
      status: "signed-in",
      signIn: { origin: "https://dohc.example.com", userId: "u-1" },
    } as unknown as AccountState;
    let changed = () => {};
    timings.follow({
      state: () => state,
      subscribe: (listener) => {
        changed = listener;
        return () => {};
      },
    });
    timings.open("Salary review", owner);
    changed();
    expect(timings.opens(owner)).toHaveLength(1);
    state = { status: "signed-out" } as unknown as AccountState;
    changed();
    expect(timings.opens(owner)).toEqual([]);
  });
});
