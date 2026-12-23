import { describe, expect, it, vi } from "vitest";
import type { AccountState } from "../server/account";

const cleared: string[] = [];
vi.mock("expo-notifications", () => ({
  PermissionStatus: { GRANTED: "granted", DENIED: "denied" },
  dismissAllNotificationsAsync: async () => void cleared.push("dismiss"),
  unregisterForNotificationsAsync: async () => void cleared.push("unregister"),
}));

const { clearAlertsAtSignOut } = await import("./nativeAlerts.ios");

const out = (pendingSignOut: "running" | "failed" | null): AccountState => ({
  status: "signed-out",
  origin: "https://dohc.example.com",
  ended: false,
  forgetFailed: false,
  pendingSignOut,
});

function account(initial: AccountState) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    move(next: AccountState) {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("clearing alerts", () => {
  it("happens when a sign-in ends, and when a launch finds a Sign out pending, once each", () => {
    const launch = account({ status: "loading" });
    clearAlertsAtSignOut(launch);
    launch.move(out("running"));
    launch.move(out("failed"));
    launch.move(out(null));
    expect(cleared).toEqual(["dismiss", "unregister"]);

    cleared.length = 0;
    const plain = account({ status: "loading" });
    clearAlertsAtSignOut(plain);
    plain.move(out(null));
    expect(cleared).toEqual([]);
    plain.move({ status: "signed-in", signIn: {} as never });
    plain.move(out(null));
    expect(cleared).toEqual(["dismiss", "unregister"]);
  });

  it("waits while the saved sign-in can't be read, until it is given up or a Sign out may be pending", () => {
    cleared.length = 0;
    const locked = account({ status: "loading" });
    clearAlertsAtSignOut(locked);
    locked.move({ status: "unreadable", what: "sign-in" });
    locked.move({ status: "signed-in", signIn: {} as never });
    expect(cleared).toEqual([]);

    const abandoned = account({ status: "loading" });
    clearAlertsAtSignOut(abandoned);
    abandoned.move({ status: "unreadable", what: "sign-in" });
    abandoned.move(out(null));
    expect(cleared).toEqual(["dismiss", "unregister"]);

    cleared.length = 0;
    const damaged = account({ status: "loading" });
    clearAlertsAtSignOut(damaged);
    damaged.move({ status: "unreadable", what: "sign-out" });
    expect(cleared).toEqual(["dismiss", "unregister"]);
  });
});
