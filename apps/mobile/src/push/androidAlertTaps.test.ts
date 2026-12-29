// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { SignIn } from "../server/account";
import { ServerError } from "../server/client";

const phone = vi.hoisted(() => ({
  tap: null as string | null,
  listeners: new Set<() => void>(),
}));
const world = vi.hoisted(() => ({
  router: { navigate: vi.fn(), push: vi.fn() },
  stores: {} as Record<string, unknown>,
  toast: null as null | {
    message: { title: string; action: { onPress(): void } };
    onClose(): void;
  },
}));
// As Alerts.kt: a tap is kept until it is forgotten by its own words, or the registration is cleared.
vi.mock("../../modules/android-alerts", () => ({
  androidAlerts: () => ({
    tap: () => phone.tap,
    forgetTap: (tap: string) => {
      if (phone.tap === tap) phone.tap = null;
    },
    addListener: (_: string, listener: () => void) => {
      phone.listeners.add(listener);
      return { remove: () => phone.listeners.delete(listener) };
    },
  }),
}));
vi.mock("expo-router", () => ({ useRouter: () => world.router }));
vi.mock("../account/AccountProvider", () => ({ useAccountStores: () => world.stores }));
vi.mock("../notices/useKeyboardCover", () => ({ useKeyboardCover: () => 0 }));
vi.mock("../notices/Toast", () => ({
  Toast: (props: NonNullable<typeof world.toast>) => {
    world.toast = props;
    return null;
  },
}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const { AlertTaps } = await import("./AlertTaps");

const named = (threadId: string) =>
  JSON.stringify({ generation: 4, workspaceId: "w1", threadId, messageId: "m1" });

/** dohc opens from a tap, signed in, on a server that can't be reached until `online`. */
async function openFrom(threadId: string) {
  let online = false;
  let generation: number | null = 4;
  let held: Promise<void> | null = null;
  phone.tap = named(threadId);
  const alerts = {
    state: () => ALERTS_ON,
    subscribe: () => () => undefined,
    generation: () => generation,
  };
  world.stores = {
    signIn: { origin: "https://dohc.example.com", isCurrent: () => true } as SignIn,
    alerts,
    workspaceList: {
      fresh: async () => {
        await held;
        if (!online) throw new ServerError("offline");
        return [{ workspaceId: "w1", showOnPhone: true, canOpen: true }];
      },
    },
    chooseWorkspace: vi.fn(),
  };
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  const draw = () => {
    world.toast = null;
    return act(async () => root.render(h(AlertTaps)));
  };
  await draw();
  return {
    draw,
    reconnect: () => (online = true),
    /** The server's next answers wait until the function this returns is called. */
    hold() {
      let release!: () => void;
      held = new Promise((done) => (release = done));
      return () => act(async () => release());
    },
    /** What the module does when alerts are turned off or the sign-in ends. */
    clear() {
      phone.tap = null;
      generation = null;
    },
    tapAnother(next: string) {
      return act(async () => {
        phone.tap = named(next);
        for (const listener of phone.listeners) listener();
      });
    },
  };
}
const ALERTS_ON = { status: "ready" };
/** As Toast's buttons: the action closes the message first, then runs, in one press. */
const press = {
  tryAgain: (toast = world.toast!) =>
    act(async () => {
      toast.onClose();
      toast.message.action.onPress();
    }),
  close: (toast = world.toast!) => act(async () => toast.onClose()),
};
const opened = () => world.router.push.mock.calls.map(([to]) => to.params.id);

beforeEach(() => {
  world.router.push.mockClear();
  world.router.navigate.mockClear();
  world.toast = null;
});

it("opens the chat of an alert tapped offline once Try again reaches the server", async () => {
  const f = await openFrom("t1");
  expect(world.toast).not.toBeNull();
  f.reconnect();
  await press.tryAgain();
  expect(world.router.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/chat/[id]",
    params: { workspace: "w1", thread: "1", id: "t1", message: "m1" },
  });
  expect(phone.tap).toBeNull();
});

it("offers Try again as often as it fails", async () => {
  const f = await openFrom("t1");
  await press.tryAgain();
  await press.tryAgain();
  expect(opened()).toEqual([]);
  f.reconnect();
  await press.tryAgain();
  expect(opened()).toEqual(["t1"]);
});

it("forgets a tap whose message is closed without another try", async () => {
  const f = await openFrom("t1");
  await press.close();
  expect(phone.tap).toBeNull();
  f.reconnect();
  await f.draw();
  expect([opened(), world.toast]).toEqual([[], null]);
});

it.each(["tryAgain", "close"] as const)(
  "opens a newer tap once, also when the message of the one before gets %s",
  async (button) => {
    const f = await openFrom("t1");
    const old = world.toast!;
    f.reconnect();
    await f.tapAnother("t2");
    await press[button](old);
    expect(opened()).toEqual(["t2"]);
  },
);

it("opens nothing for a tap from before alerts were turned off or the sign-in ended", async () => {
  const f = await openFrom("t1");
  const old = world.toast!;
  f.reconnect();
  f.clear();
  await press.tryAgain(old);
  await f.draw();
  expect([opened(), world.router.navigate.mock.calls, world.toast]).toEqual([[], [], null]);
});

it("opens only the newer of two taps when the server answers both late", async () => {
  const f = await openFrom("t1");
  f.reconnect();
  const release = f.hold();
  await press.tryAgain();
  await f.tapAnother("t2");
  await release();
  expect(opened()).toEqual(["t2"]);
});

it("opens nothing when alerts are turned off, or the sign-in ends, while a tap is loading", async () => {
  const f = await openFrom("t1");
  f.reconnect();
  const release = f.hold();
  await press.tryAgain();
  // The saved generation outlives the clearing until the server answers.
  phone.tap = null;
  await release();
  expect([opened(), world.router.navigate.mock.calls]).toEqual([[], []]);
});
