import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountState } from "../server/account";

const calls: string[] = [];
let answers: Array<string | Error> = [];
let ticket = 0;
vi.mock("react-native", () => ({
  Platform: { OS: "android", Version: 36 },
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: "post" },
    request: async (what: string) => void calls.push(`ask ${what}`),
  },
}));
vi.mock("../../modules/android-alerts", () => ({
  androidAlerts: () => ({
    hasPlayServices: () => true,
    allowed: () => true,
    ticket: () => ticket,
    clear: () => void calls.push("clear"),
    register: async (from: number, owner: string, _key: string, reuse: boolean) => {
      calls.push(`register ${from} ${owner} ${reuse}`);
      const answer = answers.shift();
      if (answer === undefined || answer instanceof Error) throw answer ?? new Error("none");
      return answer;
    },
  }),
}));

const { clearAlertsAtSignOut, nativeAlerts } = await import("./nativeAlerts");
const { NotRegisteredError } = await import("./alerts");

const out = (pendingSignOut: "running" | "failed" | null = null): AccountState => ({
  status: "signed-out",
  origin: "https://dohc.example.com",
  ended: false,
  forgetFailed: false,
  pendingSignOut,
});
const signedIn: AccountState = { status: "signed-in", signIn: {} as never };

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

beforeEach(() => {
  calls.length = 0;
  answers = [];
  vi.useFakeTimers();
});
afterEach(() => void vi.useRealTimers());

describe("Android's registration", () => {
  const request = { owner: "o u", serverKey: "key", reuse: false };

  it("tries Google again after a failure, three times in all", async () => {
    answers = [new Error("INTERNAL_ERROR"), "address"];
    const token = nativeAlerts.token({ ...request, live: () => true });
    await vi.runAllTimersAsync();
    expect(await token).toBe("address");
    const failing = expect(
      nativeAlerts.token({ ...request, live: () => true }),
    ).rejects.toBeInstanceOf(NotRegisteredError);
    await vi.runAllTimersAsync();
    await failing;
    expect(calls).toHaveLength(5);
  });

  it("makes no other registration once the sign-in has ended", async () => {
    let live = true;
    ticket = 7;
    const failing = expect(
      nativeAlerts.token({ ...request, live: () => live }),
    ).rejects.toBeInstanceOf(NotRegisteredError);
    await vi.advanceTimersByTimeAsync(500);
    live = false;
    await vi.runAllTimersAsync();
    await failing;
    expect(calls).toEqual(["register 7 o u false"]);
  });
});

describe("clearing Android's alerts", () => {
  it("is done before anything after the sign-out runs, once, and at a launch with nobody signed in", () => {
    const one = account({ status: "loading" });
    clearAlertsAtSignOut(one);
    one.move(signedIn);
    expect(calls).toEqual([]);
    one.move(out("running"));
    expect(calls).toEqual(["clear"]);
    one.move(out());
    expect(calls).toEqual(["clear"]);
    one.move(signedIn);
    one.move(out());
    expect(calls).toEqual(["clear", "clear"]);

    calls.length = 0;
    const launched = account({ status: "loading" });
    clearAlertsAtSignOut(launched);
    launched.move(out());
    expect(calls).toEqual(["clear"]);
  });

  it("waits while the saved sign-in is loading or can't be read", () => {
    const locked = account({ status: "loading" });
    clearAlertsAtSignOut(locked);
    locked.move({ status: "unreadable", what: "sign-in" });
    locked.move(signedIn);
    expect(calls).toEqual([]);
    locked.move({ status: "unreadable", what: "sign-out" });
    expect(calls).toEqual(["clear"]);
  });
});
