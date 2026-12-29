// @vitest-environment jsdom
import { accountWords } from "@dohc/interface-words/account";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createDraftStore } from "../conversation/drafts";
import { questionId } from "../notices/decisionStack";
import { createServerClient } from "../server/client";
import { createOutbox } from "../server/outbox";
import { appleDevices } from "../server/pushDevices";
import { readGeneration, saveRegistration } from "../server/pushRegistration";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import { ownerOf } from "./alertReply";
import { createAlerts, type Alerts } from "./alerts";
import { createTappedReplies } from "./tappedReplies";

const world = vi.hoisted(() => ({
  response: null as unknown,
  router: { navigate: vi.fn(), push: vi.fn() },
  stores: {} as Record<string, unknown>,
  toasts: [] as {
    title: string;
    body?: string;
    action?: { label: string; onPress(): void };
    onClose?: () => void;
  }[],
}));
vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "default",
  useLastNotificationResponse: () => world.response,
  clearLastNotificationResponse: () => {
    world.response = null;
  },
}));
vi.mock("expo-router", () => ({ useRouter: () => world.router, useIsFocused: () => true }));
vi.mock("../account/ProblemLine", () => ({ ProblemLine: () => null }));
vi.mock("../conversation/ReplyContext", () => ({ ReplyContext: () => null }));
vi.mock("../conversation/Composer", () => ({
  // Like the phone's field, an edited input doesn't accept a new seed, even when empty.
  Composer: ({ initialText, onText }: { initialText: string; onText(text: string): void }) =>
    h("input", {
      defaultValue: initialText,
      onInput: (event) => onText(event.currentTarget.value),
    }),
}));
vi.mock("../account/AccountProvider", () => ({ useAccountStores: () => world.stores }));
vi.mock("../notices/useKeyboardCover", () => ({ useKeyboardCover: () => 0 }));
vi.mock("../notices/Toast", () => ({
  Toast: (props: { message: (typeof world.toasts)[number]; onClose(): void }) => {
    const { action, ...message } = props.message;
    // As the real one does, it closes before its action runs.
    const onPress = () => {
      props.onClose();
      action?.onPress();
    };
    world.toasts.push({
      ...message,
      ...(action ? { action: { label: action.label, onPress } } : {}),
      onClose: props.onClose,
    });

    return null;
  },
}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const { AlertTaps } = await import("./AlertTaps.ios");
const { AnswerComposer } = await import("../conversation/AnswerComposer");

const OWNER = { origin: "https://dohc.example.com", userId: "u-1" };
const NAMED = { generation: 4, workspaceId: "w1", threadId: "t1", messageId: "q1" };
const never = () => new Promise<Answer>(() => {});

/** dohc opens from a tap on an unsent reply's alert, on a phone whose registration is 4, and draws. */
const listedTrip = {
  status: 200,
  body: {
    ok: true,
    workspaces: [{ workspaceId: "w1", name: "Trip", canOpen: true, showOnPhone: true }],
  },
};
function offlineServer() {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", "offline");
  return server;
}

async function openFrom(
  data: object | null,
  server = testServer(),
  before?: (disk: KeptDisk) => void,
  againMs?: number,
) {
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
  before?.(disk);
  world.toasts = [];
  world.router.push.mockClear();
  const account = { state: () => state, subscribe: () => () => undefined };
  const generation = () => readGeneration(store, OWNER);
  const tappedReplies = createTappedReplies({ outbox, drafts, generation, againMs });
  onTestFinished(tappedReplies.follow(account));
  world.stores = {
    signIn,
    alerts,
    workspaceList: null,
    chooseWorkspace: vi.fn(),
    tappedReplies,
    answerDrafts: drafts.answersFor(signIn),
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
  if (data) respond("reply-1", data);
  else world.response = null;
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => root.render(h(AlertTaps, { key: "taps" })));
  void alerts.sync();
  const kept = () =>
    disk.sql(
      "SELECT json_extract(question, '$[1]') AS chat_id, json_extract(draft, '$.otherText') AS text FROM answer_drafts",
    );
  /** Lets local reads and writes finish, and no request that waits. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  const draw = () => act(async () => root.render(h(AlertTaps, { key: "taps" })));
  const tap = (replyId: string, extra: object) => {
    respond(replyId, extra);
    return draw();
  };
  const again = () => act(async () => world.toasts.at(-1)!.action!.onPress());
  return {
    disk,
    signIn,
    alerts,
    outbox,
    server,
    kept,
    settle,
    draw,
    tap,
    again,
    drafts: drafts.answersFor(signIn),
  };
}

it("keeps an offline alert through restart when typing resumes in an open answer", async () => {
  const f = await openFrom(null, offlineServer());
  await f.settle();
  const key = questionId(NAMED);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  onTestFinished(() => act(() => root.unmount()));
  await act(async () =>
    root.render(
      h(AnswerComposer, {
        draftKey: key,
        placeholder: "",
        replyTo: { name: "Nova", excerpt: "When?", answers: true },
        lanes: { post: false, send: true },
        blocked: null,
        problem: null,
        onCancelReply: vi.fn(),
        onLayoutHeight: vi.fn(),
        onSubmit: vi.fn(),
      }),
    ),
  );
  const field = screen.querySelector("input")!;
  const type = (text: string) =>
    act(async () => {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("x");
  await type("");
  await f.drafts.save();
  expect(f.kept()).toEqual([]);
  // The only other copy is an unattempted write from an indeterminate commit.
  f.disk.failCommits = { match: /RETURNING/, lands: true };
  await expect(
    f.outbox.enqueue({
      operationId: "r1",
      workspaceId: "w1",
      write: {
        operation: "reply",
        args: { threadId: "t1", body: "Tuesday", resolves: { messageId: "q1" } },
      },
    }),
  ).rejects.toMatchObject({ kind: "indeterminate" });
  f.disk.failCommits = null;
  expect(f.outbox.signOutCounts()).toEqual({ unsent: 1, maySend: 0 });
  await f.tap("r1", {});
  await f.settle();
  expect(f.outbox.state().records).toEqual([]);
  expect(screen.querySelector("input")).toBe(field);
  await type("W");
  await f.drafts.save();
  f.disk.crash();
  const cold = createDraftStore({ store: f.disk.launch(), held: () => false }).answersFor(f.signIn);
  await cold.load();
  expect(cold.text(key)).toBe("W");
  expect(
    cold
      .keys()
      .filter(cold.copyOnly)
      .map((id) => cold.get(id)?.otherText),
  ).toEqual(["Tuesday"]);
  expect(f.disk.rows()).toEqual([]);
  expect(world.router.push).not.toHaveBeenCalled();
});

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
  const server = offlineServer();
  const f = await openFrom(data, server);
  await f.settle();
  expect(f.kept()).toEqual([]);
  expect(world.toasts.map((toast) => toast.body)).not.toContain("Tuesday");
});

it("shows the words while the server can't be reached, and Try again doesn't add them twice", async () => {
  const server = offlineServer();
  const f = await openFrom({ owner: ownerOf(OWNER) }, server);
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotSent, body: "Tuesday" });
  f.disk.sql("UPDATE answer_drafts SET draft = json_set(draft, '$.otherText', 'Tuesday at noon')");
  await act(async () => world.toasts.at(-1)!.action!.onPress());
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ body: "Tuesday" });
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday at noon" }]);
});

const failRegistration = (disk: KeptDisk) => void (disk.failReads = /push_registrations/);

it("asks again whose words an alert shown before dohc ran holds, when the phone's registration can't be read", async () => {
  const server = offlineServer();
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

const opens = () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", "offline");
  server.on("GET", "/sync/account/workspaces", listedTrip);
  return server;
};

it.each([false, true])(
  "never promotes a conflicting alert after dismissal and clearing the answer (save blocked: %s)",
  async (blocked) => {
    const key = JSON.stringify(["w1", "t1", "q1"]);
    const f = await openFrom(
      {},
      opens(),
      (disk) => {
        disk.sql(
          "INSERT INTO answer_drafts VALUES (?, ?, ?, ?)",
          OWNER.origin,
          OWNER.userId,
          key,
          JSON.stringify({ selection: null, otherText: "Wednesday" }),
        );
        if (blocked) disk.failCommits = { match: /answer_drafts/, lands: false };
      },
      20,
    );
    await f.settle();
    const toast = world.toasts.at(-1)!;
    expect(toast).toMatchObject({
      title: blocked ? chatWords.replyNotKept : chatWords.replyNotSent,
      body: "Tuesday",
      action: { label: blocked ? noticesWords.tryAgain : noticesWords.needsYou },
    });
    expect(
      f
        .kept()
        .map((row) => row.text)
        .sort(),
    ).toEqual(blocked ? ["Wednesday"] : ["Tuesday", "Wednesday"]);
    await act(async () => toast.onClose!());
    const shown = world.toasts.length;
    f.drafts.clear(key);
    f.disk.failCommits = null;
    await f.settle();
    expect(world.toasts).toHaveLength(shown);
    expect(f.kept().map((row) => row.text)).toEqual(["Tuesday"]);
    expect(f.drafts.get(key)).toBeUndefined();
    expect(world.router.push).not.toHaveBeenCalled();
    expect(f.outbox.state().records).toEqual([]);
    const [copy] = f.drafts.keys();
    expect(f.drafts.get(copy!)?.otherText).toBe("Tuesday");
    f.drafts.discard(copy!, f.drafts.get(copy!));
    await f.tap("reply-1", {});
    await f.settle();
    expect(f.kept()).toEqual([]);
    expect(world.router.push).not.toHaveBeenCalled();
  },
);

it.each([{}, { reply: undefined, replyId: undefined, replyWaiting: true }])(
  "ignores another account's reply even if this registration and chat have the same IDs (%j)",
  async (extra) => {
    const f = await openFrom({ owner: ownerOf({ ...OWNER, userId: "u-2" }), ...extra }, opens());
    await f.settle();
    expect(f.kept()).toEqual([]);
    expect(world.stores.chooseWorkspace).not.toHaveBeenCalled();
    expect(world.router.push).not.toHaveBeenCalled();
  },
);

it("opens a poll from the push payload without answering it with a previous unsent reply", async () => {
  const f = await openFrom({}, offlineServer());
  await f.settle();
  f.server.on("GET", "/sync/account/workspaces", listedTrip);
  world.response = {
    actionIdentifier: "default",
    notification: {
      date: 2,
      request: {
        identifier: "room",
        content: { data: null },
        trigger: { type: "push", payload: { ...NAMED, messageId: "poll" } },
      },
    },
  };
  await f.draw();
  await f.settle();
  expect(world.router.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/chat/[id]",
    params: { workspace: "w1", thread: "1", id: "t1", message: "poll" },
  });
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
  expect(f.outbox.state().records).toEqual([]);
});

it("ignores a repeated tap on an earlier reply while opening the latest question", async () => {
  const list = opens();
  const slow = deferred<Answer>();
  list.on("GET", "/sync/account/workspaces", () => slow.promise);
  const f = await openFrom({}, list);
  await f.settle();
  await f.tap("reply-2", { threadId: "t2", messageId: "q2", reply: "Friday" });
  await f.settle();
  await f.tap("reply-1", {});
  slow.resolve(listedTrip);
  await f.settle();
  expect(world.router.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/chat/[id]",
    params: { workspace: "w1", thread: "1", id: "t2", message: "q2", answer: "q2" },
  });
  expect(f.kept()).toHaveLength(2);
});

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
    disk.failCommits = { match: /answer_drafts/, lands: false };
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

it("opens nothing by itself after the person closes the word that a reply can't be saved", async () => {
  const f = await openFrom(
    { owner: ownerOf(OWNER) },
    opens(),
    (disk) => (disk.failCommits = { match: /answer_drafts/, lands: false }),
    20,
  );
  await f.settle();
  await act(async () => world.toasts.at(-1)!.onClose!());
  f.disk.failCommits = null;
  await f.settle();
  expect(f.kept()).toEqual([{ chat_id: "t1", text: "Tuesday" }]);
  // It was saved later, by itself. The person may be anywhere by then, so they say whether to open it.
  expect(world.router.push).not.toHaveBeenCalled();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotSent, body: "Tuesday" });
  await f.again();
  await f.settle();
  expect(world.router.push).toHaveBeenCalledOnce();
});

it("opens the last tapped chat alone, whichever is looked up first", async () => {
  const list = opens();
  const slow = deferred<Answer>();
  const answer = listedTrip;
  list.on("GET", "/sync/account/workspaces", () => slow.promise);
  const f = await openFrom({ owner: ownerOf(OWNER) }, list);
  await f.settle();
  f.disk.failCommits = { match: /answer_drafts/, lands: false };
  await f.tap("reply-2", { threadId: "t2", messageId: "q2", reply: "Friday" });
  slow.resolve(answer);
  await f.settle();
  expect(world.router.push).not.toHaveBeenCalled();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotKept, body: "Friday" });

  f.disk.failCommits = null;
  await f.again();
  await f.settle();
  expect(world.router.push).toHaveBeenCalledOnce();
  expect(world.router.push).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ id: "t2", answer: "q2" }) }),
  );
});

it("says of each reply it can't save, though the person closed what it said of another", async () => {
  const f = await openFrom({ owner: ownerOf(OWNER) }, opens(), (disk) => {
    disk.failCommits = { match: /answer_drafts/, lands: false };
  });
  await f.settle();
  await f.tap("reply-2", { threadId: "t2", messageId: "q2", reply: "Friday" });
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ body: "Tuesday" });
  await act(async () => world.toasts.at(-1)!.onClose!());
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotKept, body: "Friday" });
});

it.each<[string, object, RegExp | null]>([
  ["can't be saved", { owner: ownerOf(OWNER) }, null],
  ["can't be read", {}, /push_registrations/],
])("opens no other reply's chat on Try again for one that %s", async (_, first, unread) => {
  const f = await openFrom(first, opens(), (disk) => {
    disk.failReads = unread;
    disk.failCommits = { match: /answer_drafts/, lands: false };
  });
  await f.settle();
  await f.tap("reply-2", {
    threadId: "t2",
    messageId: "q2",
    reply: "Friday",
    owner: ownerOf(OWNER),
  });
  await f.settle();
  // Closes what it says of the second, which it shows first when it can't read the other.
  const close = () => act(async () => world.toasts.at(-1)!.onClose!());
  if (unread) {
    expect(world.toasts.at(-1)).toMatchObject({ body: "Friday" });
    await close();
  } else expect(world.toasts.at(-1)).toMatchObject({ body: "Tuesday" });
  f.disk.failReads = f.disk.failCommits = null;
  await f.again();
  await f.settle();
  expect(f.kept()).toHaveLength(2);
  expect(world.router.push).not.toHaveBeenCalled();
});

it("doesn't open by itself what the person closed the offline word about", async () => {
  const server = opens();
  server.on("GET", "/sync/account/workspaces", "offline");
  const f = await openFrom({ owner: ownerOf(OWNER) }, server);
  await f.settle();
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotSent, body: "Tuesday" });
  await act(async () => world.toasts.at(-1)!.onClose!());
  server.on("GET", "/sync/account/workspaces", listedTrip);
  await act(() => f.alerts.sync());
  await f.settle();
  expect(world.router.push).not.toHaveBeenCalled();
});

it("says it can't save the words while the server hasn't answered about alerts", async () => {
  const server = testServer();
  server.on("GET", "/sync/push/devices", never);
  server.on("GET", "/sync/account/workspaces", never);
  const f = await openFrom({ owner: ownerOf(OWNER) }, server, (disk) => {
    disk.failCommits = { match: /answer_drafts/, lands: false };
  });
  await f.settle();
  expect(f.alerts.state().status).toBe("loading");
  expect(world.toasts.at(-1)).toMatchObject({ title: chatWords.replyNotKept, body: "Tuesday" });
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
