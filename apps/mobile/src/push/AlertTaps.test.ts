// @vitest-environment jsdom
import { chatWords } from "@dohc/interface-words/notices";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createDraftStore } from "../conversation/drafts";
import { createServerClient } from "../server/client";
import { createOutbox } from "../server/outbox";
import { appleDevices } from "../server/pushDevices";
import { saveRegistration } from "../server/pushRegistration";
import { keptDisk } from "../server/testKeptDisk";
import { testServer, type Answer } from "../server/testServer";
import { ownerOf } from "./alertReply";
import { createAlerts, type Alerts } from "./alerts";

const world = vi.hoisted(() => ({
  response: null as unknown,
  stores: {} as Record<string, unknown>,
  toasts: [] as { title: string; body?: string; action?: { onPress(): void } }[],
}));
vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "default",
  useLastNotificationResponse: () => world.response,
  clearLastNotificationResponse: () => undefined,
}));
vi.mock("expo-router", () => {
  const router = { navigate: vi.fn(), push: vi.fn() };
  return { useRouter: () => router };
});
vi.mock("../account/AccountProvider", () => ({ useAccountStores: () => world.stores }));
vi.mock("../notices/useKeyboardCover", () => ({ useKeyboardCover: () => 0 }));
vi.mock("../notices/Toast", () => ({
  Toast: ({ message }: { message: (typeof world.toasts)[number] }) => {
    world.toasts.push(message);
    return null;
  },
}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const { AlertTaps } = await import("./AlertTaps.ios");

const OWNER = { origin: "https://dohc.example.com", userId: "u-1" };
const NAMED = { generation: 4, workspaceId: "w1", threadId: "t1", messageId: "q1" };
const never = () => new Promise<Answer>(() => {});

/** dohc opens from a tap on an unsent reply's alert, on a phone whose registration is `generation`, and draws. */
async function openFrom(data: object, server = testServer()) {
  const disk = keptDisk();
  const store = disk.launch();
  await saveRegistration(store, OWNER, true, 4);
  const session = new AbortController();
  const signIn = {
    ...OWNER,
    isCurrent: () => !session.signal.aborted,
    client: createServerClient({
      origin: OWNER.origin,
      token: "tok",
      fetch: server.fetch,
      signal: session.signal,
    }),
  } as SignIn;
  const outbox = createOutbox({ store, sleep: () => new Promise(() => {}) });
  const state: AccountState = { status: "signed-in", signIn };
  outbox.follow({ state: () => state, subscribe: () => () => undefined });
  const drafts = createDraftStore({ store, held: () => false });
  // As AccountProvider does once signed in.
  void drafts.load(signIn);
  const alerts: Alerts = createAlerts({
    signIn,
    store,
    devices: appleDevices("production"),
    native: {
      permission: async () => "granted",
      ask: async () => "granted",
      token: async () => "ab".repeat(32),
      onToken: () => () => undefined,
    },
  });
  world.toasts = [];
  world.stores = { signIn, alerts, workspaceList: null, chooseWorkspace: vi.fn(), outbox, drafts };
  world.response = {
    actionIdentifier: "default",
    notification: {
      date: 1,
      request: {
        identifier: "dohc-reply:reply-1",
        trigger: null,
        content: { data: { ...NAMED, reply: "Tuesday", replyId: "reply-1", ...data } },
      },
    },
  };
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => root.render(h(AlertTaps)));
  void alerts.sync();
  const kept = () => disk.sql("SELECT chat_id, text FROM message_drafts");
  /** Lets local reads and writes finish, and no request that waits. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  return { disk, alerts, server, kept, settle };
}

it.each<[string, object]>([
  ["names its account", { owner: ownerOf(OWNER) }],
  ["was shown before dohc ran, and names this phone's registration", {}],
])(
  "keeps the words of an unsent reply whose alert %s, before the server answers anything",
  async (_, data) => {
    const server = testServer();
    server.on("GET", "/sync/push/devices", never);
    server.on("GET", "/sync/account/workspaces", never);
    const f = await openFrom(data, server);
    await f.settle();
    expect(f.alerts.state().status).toBe("loading");
    f.disk.crash();
    expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
  },
);

it.each<[string, object]>([
  ["another account wrote", { owner: ownerOf({ ...OWNER, userId: "u-2" }) }],
  ["another registration's alert holds", { generation: 3 }],
])("neither keeps nor shows words %s", async (_, data) => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", "offline");
  const f = await openFrom(data, server);
  await f.settle();
  expect(f.kept()).toEqual([]);
  expect(world.toasts.map((toast) => toast.body)).not.toContain("Tuesday");
});

it("shows the words while the server can't be reached, and Try again doesn't add them twice", async () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", "offline");
  const f = await openFrom({ owner: ownerOf(OWNER) }, server);
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotSent, body: "Tuesday" });
  f.disk.sql("UPDATE message_drafts SET text = 'Tuesday at noon'");
  await act(async () => world.toasts.at(-1)!.action!.onPress());
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ body: "Tuesday" });
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday at noon" }]);
});
