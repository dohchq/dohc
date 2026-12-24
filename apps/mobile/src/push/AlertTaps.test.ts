// @vitest-environment jsdom
import { accountWords } from "@dohc/interface-words/account";
import { chatWords } from "@dohc/interface-words/notices";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createDraftStore } from "../conversation/drafts";
import { createServerClient } from "../server/client";
import { createOutbox } from "../server/outbox";
import { saveRegistration } from "../server/pushRegistration";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { testServer, type Answer } from "../server/testServer";
import { ownerOf } from "./alertReply";
import { createAlerts, type Alerts } from "./alerts";

const world = vi.hoisted(() => ({
  response: null as unknown,
  router: { navigate: vi.fn(), push: vi.fn() },
  stores: {} as Record<string, unknown>,
  toasts: [] as { title: string; body?: string; action?: { onPress(): void } }[],
}));
vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "default",
  useLastNotificationResponse: () => world.response,
  clearLastNotificationResponse: () => undefined,
}));
vi.mock("expo-router", () => ({ useRouter: () => world.router }));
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

/** dohc opens from a tap on an unsent reply's alert, on a phone whose registration is 4, and draws. */
async function openFrom(data: object, server = testServer(), before?: (disk: KeptDisk) => void) {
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
    environment: "production",
    native: {
      permission: async () => "granted",
      ask: async () => "granted",
      token: async () => "ab".repeat(32),
      onToken: () => () => undefined,
    },
  });
  before?.(disk);
  world.toasts = [];
  world.router.push.mockClear();
  const account = { state: () => state, subscribe: () => () => undefined };
  world.stores = {
    account,
    signIn,
    alerts,
    workspaceList: null,
    chooseWorkspace: vi.fn(),
    outbox,
    drafts,
  };
  const respond = (replyId: string, extra: object) => {
    world.response = {
      actionIdentifier: "default",
      notification: {
        date: 1,
        request: {
          identifier: `dohc-reply:${replyId}`,
          trigger: null,
          content: { data: { ...NAMED, reply: "Tuesday", replyId, ...extra } },
        },
      },
    };
  };
  respond("reply-1", data);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => root.render(h(AlertTaps, { key: "taps" })));
  void alerts.sync();
  const kept = () => disk.sql("SELECT chat_id, text FROM message_drafts");
  /** Lets local reads and writes finish, and no request that waits. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  const tap = (replyId: string, extra: object) => {
    respond(replyId, extra);
    return act(async () => root.render(h(AlertTaps, { key: "taps" })));
  };
  const again = () => act(async () => world.toasts.at(-1)!.action!.onPress());
  return { disk, alerts, outbox, server, kept, settle, tap, again };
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

const failRegistration = (disk: KeptDisk) => void (disk.failReads = /push_registrations/);

it("asks again whose words an alert shown before dohc ran holds, when the phone's registration can't be read", async () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", "offline");
  const f = await openFrom({}, server, failRegistration);
  await f.settle();
  expect(f.kept()).toEqual([]);
  // Nothing says the words are gone, or whose they are, and the person can ask again.
  expect(world.toasts.at(-1)).toMatchObject({ title: accountWords.savedUnreadable });

  f.disk.failReads = null;
  await act(async () => world.toasts.at(-1)!.action!.onPress());
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotSent, body: "Tuesday" });
  await act(async () => world.toasts.at(-1)!.action!.onPress());
  await f.settle();
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
});

it("keeps the words by itself once alerts have read the registration it couldn't", async () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", "offline");
  const f = await openFrom({}, server, failRegistration);
  f.disk.failReads = null;
  await act(() => f.alerts.sync());
  await f.settle();
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
});

const opens = () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", {
    status: 200,
    body: {
      ok: true,
      workspaces: [{ workspaceId: "w1", name: "Trip", canOpen: true, showOnPhone: true }],
    },
  });
  return server;
};

it("opens the question once the phone's registration can be read again", async () => {
  const f = await openFrom({}, opens(), failRegistration);
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: accountWords.savedUnreadable });
  f.disk.failReads = null;
  await f.again();
  await f.settle();
  expect(world.router.push).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ id: "t1", answer: "q1" }) }),
  );
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
});

it("shows the words, and opens nothing, until they are on disk", async () => {
  const f = await openFrom({ owner: ownerOf(OWNER) }, opens(), (disk) => {
    disk.failCommits = { match: /message_drafts/, lands: false };
  });
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotKept, body: "Tuesday" });
  expect(world.router.push).not.toHaveBeenCalled();
  f.disk.failCommits = null;
  await f.again();
  await f.settle();
  expect(world.router.push).toHaveBeenCalledOnce();
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
});

it.each<[string, RegExp]>([
  ["the outbox can't be read", /outbox/],
  ["the phone's registration can't be read", /push_registrations/],
])("keeps the words of two replies tapped while %s", async (_, unread) => {
  const f = await openFrom({}, opens(), (disk) => (disk.failReads = unread));
  await f.settle();
  await f.tap("reply-2", { threadId: "t2", messageId: "q2", reply: "Friday" });
  await f.settle();
  expect(f.kept()).toEqual([]);
  expect(world.toasts.at(-1)).toMatchObject({ title: accountWords.savedUnreadable });
  f.disk.failReads = null;
  await f.again();
  await f.settle();
  expect(f.kept()).toHaveLength(2);
  expect(f.kept()).toEqual(
    expect.arrayContaining([
      { chat_id: "t1", text: "Tuesday" },
      { chat_id: "t2", text: "Friday" },
    ]),
  );
});
