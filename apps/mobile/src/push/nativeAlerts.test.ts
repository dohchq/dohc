import { chatWords } from "@dohc/interface-words/notices";
import { describe, expect, it, vi } from "vitest";
import type { AccountState } from "../server/account";

const cleared: string[] = [];
vi.mock("expo-notifications", () => ({
  PermissionStatus: { GRANTED: "granted", DENIED: "denied" },
  clearLastNotificationResponse: () => void cleared.push("last tap"),
  unregisterForNotificationsAsync: async () => void cleared.push("unregister"),
}));

const replies: unknown[] = [];
vi.mock("../../modules/alert-reply", () => ({
  alertReplies: () => ({
    clear: async (told: unknown) => {
      cleared.push("alerts");
      replies.push(told);
    },
  }),
}));
vi.stubGlobal("__DEV__", false);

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
    expect(cleared).toEqual(["alerts", "last tap", "unregister"]);

    cleared.length = 0;
    const plain = account({ status: "loading" });
    clearAlertsAtSignOut(plain);
    plain.move(out(null));
    expect(cleared).toEqual([]);
    plain.move({ status: "signed-in", signIn: {} as never });
    plain.move(out(null));
    expect(cleared).toEqual(["alerts", "last tap", "unregister"]);
  });

  it("takes the replies being sent with it, and says so when the server ended the session", () => {
    const signedIn: AccountState = { status: "signed-in", signIn: {} as never };
    const leaving = account(signedIn);
    clearAlertsAtSignOut(leaving);
    replies.length = 0;
    leaving.move(out(null));
    expect(replies).toEqual([null]);

    const ended = account(signedIn);
    clearAlertsAtSignOut(ended);
    ended.move({ ...out(null), ended: true } as AccountState);
    expect(replies[1]).toEqual({ title: chatWords.replyEnded, body: chatWords.replyEndedBody });
    cleared.length = 0;
  });

  // A reply can start dohc, and one failed read then must not take its words.
  it.each(["sign-in", "sign-out"] as const)(
    "waits while the phone can't read its %s, until it can, or a Sign out is pending, or it is given up",
    (what) => {
      const launch = () => {
        cleared.length = replies.length = 0;
        const launched = account({ status: "loading" });
        clearAlertsAtSignOut(launched);
        launched.move({ status: "unreadable", what });
        expect([...cleared, ...replies]).toEqual([]);
        return launched;
      };
      launch().move({ status: "signed-in", signIn: {} as never });
      expect([...cleared, ...replies]).toEqual([]);
      launch().move(out(null));
      expect(cleared).toEqual(["alerts", "last tap", "unregister"]);
      launch().move(out("failed"));
      expect(cleared).toEqual(["alerts", "last tap", "unregister"]);
    },
  );
});
