// @vitest-environment jsdom
import { chatWords } from "@dohc/interface-words/notices";
import { collectionWords } from "@dohc/interface-words/collections";
import { sharingWords } from "@dohc/interface-words/sharing";
import { canvasWords } from "@dohc/interface-words/workspace";
import { act, createElement as h, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReceivedLists from "../../app/received-lists";
import ReceivedRoom from "../../app/received-room";
import * as confirmations from "../confirm";
import { createServerClient } from "../server/client";
import { deferred, testServer, type Answer, type Call } from "../server/testServer";

// What a person sends from a shared canvas's screens while the app leaves the front, as when they lock the phone.

const world = vi.hoisted(() => ({
  signIn: null as unknown,
  active: "active",
  listeners: new Set<(state: string) => void>(),
  params: {} as Record<string, string>,
  back: null as null | ((event: { repeat(): void }) => void),
}));

vi.mock("react-native", () => {
  const Box = ({ children }: { children?: ReactNode }) => h("div", null, children);
  return {
    AppState: {
      get currentState() {
        return world.active;
      },
      addEventListener: (_: string, run: (state: string) => void) => {
        world.listeners.add(run);
        return { remove: () => world.listeners.delete(run) };
      },
    },
    FlatList: (props: {
      data: readonly unknown[];
      renderItem(row: { item: unknown }): ReactNode;
      ListHeaderComponent?: ReactNode;
    }) =>
      h(
        "div",
        null,
        props.ListHeaderComponent,
        ...props.data.map((item, key) => h("div", { key }, props.renderItem({ item }))),
      ),
    Platform: { OS: "ios" },
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      h("button", { onClick: onPress }, children),
    ScrollView: Box,
    StyleSheet: { create: (styles: unknown) => styles },
    ActivityIndicator: () => null,
    Text: ({ children, accessibilityRole }: { children?: ReactNode; accessibilityRole?: string }) =>
      h("span", { role: accessibilityRole }, children),
    TextInput: (props: { value: string; onChangeText(text: string): void }) =>
      h("input", { value: props.value, onChange: (e) => props.onChangeText(e.target.value) }),
    View: Box,
  };
});
vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
  useLocalSearchParams: () => world.params,
  usePreventRemove: (enabled: boolean, handler: typeof world.back) => {
    world.back = enabled ? handler : null;
  },
  useRouter: () => ({}),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({ children }: { children?: ReactNode }) => h("div", null, children),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@legendapp/list/keyboard", () => ({ KeyboardAwareLegendList: () => null }));
vi.mock("../account/AccountProvider", () => ({ useSignIn: () => world.signIn }));
vi.mock("../backCloses", () => ({ useBackCloses: () => {} }));
vi.mock("./Composer", () => ({
  Dock: ({ children }: { children?: ReactNode }) => h("div", null, children),
  dockOffset: () => ({ opened: 0 }),
}));
vi.mock("../collections/FieldInput", () => ({
  FieldInput: (props: { draft: string; onChange(next: string): void }) =>
    h("input", { value: props.draft, onChange: (e) => props.onChange(e.target.value) }),
}));
vi.mock("../notices/ActionPill", () => ({
  ActionPill: (props: { label: string; disabled?: boolean; onPress(): void }) =>
    h("button", { disabled: props.disabled, onClick: props.onPress }, props.label),
}));
vi.mock("../sampleOnly", () => ({ signedInOnly: (screen: unknown) => screen }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../touch", () => ({ TOUCH: 44, ripple: () => null, pressFill: () => null }));
vi.mock("../icons", () => ({ TriangleAlert: () => h("i") }));
vi.mock("../DohcMark", () => ({ DohcMark: () => null }));

const SHARE = "/sync/account/received-canvases/share-1";
const ok = (body: object): Answer => ({ status: 200, body: { ok: true, ...body } });
let server: ReturnType<typeof testServer>;
let screen: HTMLElement;
let unmount: () => Promise<void>;

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));
const changeState = (state: "active" | "inactive") => {
  world.active = state;
  world.listeners.forEach((run) => run(state));
};
const show = async (state: "active" | "inactive") => {
  await act(async () => changeState(state));
  await settle();
};
const button = (label: string) =>
  [...screen.querySelectorAll("button")].find((each) => each.textContent?.includes(label));
const press = async (label: string) => {
  const found = button(label);
  if (!found) throw new Error(`No ${label} in: ${screen.textContent}`);
  await act(async () => found.click());
  await settle();
};
const type = async (text: string) => {
  const input = screen.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function mount(Screen: ComponentType) {
  screen = document.createElement("div");
  document.body.append(screen);
  const root = createRoot(screen);
  unmount = async () => {
    await act(async () => root.unmount());
    screen.remove();
  };
  const render = async () => {
    await act(async () => root.render(h(Screen)));
    await settle();
  };
  await render();
  return render;
}

function signIn(userId: string) {
  return {
    client: createServerClient({
      ...server,
      token: "phone",
      signal: new AbortController().signal,
    }),
    isCurrent: () => true,
    origin: server.origin,
    userId,
  };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server = testServer();
  world.active = "active";
  world.params = { shareId: "share-1", datasetId: "fair" };
  world.signIn = signIn("someone");
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a message to a shared Room", () => {
  const writable = ok({ olderCursor: null, canPost: true, messages: [] });
  const posts = () => server.calls.filter((call) => call.method === "POST");
  async function sendThenLock(...answers: (Answer | (() => Promise<Answer>))[]) {
    server.on("GET", `${SHARE}/room`, writable);
    server.on("POST", `${SHARE}/room`, ...answers);
    const render = await mount(ReceivedRoom);
    await type("On my way");
    await press(chatWords.send);
    await show("inactive");
    return render;
  }

  it("confirms a send that finished while locked even if the next read fails", async () => {
    const answer = deferred<Answer>();
    await sendThenLock(() => answer.promise);
    expect(posts()[0]!.signal.aborted).toBe(false);
    server.on("GET", `${SHARE}/room`, "offline", { status: 404 }, writable);
    answer.resolve(ok({ messageId: "m-1" }));
    await settle();
    await show("active");
    expect(screen.querySelector('[role="alert"]')?.textContent).toContain(sharingWords.postSent);
    expect(screen.querySelectorAll("button")).toHaveLength(1);
    await press(canvasWords.refresh);
    expect(screen.textContent).toContain(canvasWords.changedRoom);
    expect(screen.querySelector('[role="alert"]')).toBeNull();
    expect(button(sharingWords.retryPost)).toBeUndefined();
    await press(canvasWords.refresh);
    expect(screen.textContent).not.toContain(sharingWords.pendingPost);
    expect(screen.querySelector("input")!.value).toBe("");
    expect(posts()).toHaveLength(1);
  });

  it("checks access once and retries the exact send when both the reply and the Room read failed", async () => {
    const answer = deferred<Answer>();
    const check = deferred<Answer>();
    await sendThenLock(() => answer.promise, ok({ messageId: "m-1" }));
    server.on("GET", `${SHARE}/room`, "offline", () => check.promise, writable);
    answer.resolve("offline");
    await settle();
    await show("active");
    expect(screen.textContent).toContain(sharingWords.pendingPost);
    expect(screen.textContent).toContain("On my way");
    const retry = button(sharingWords.retryPost)!;
    const count = server.calls.length;
    await act(async () => {
      retry.click();
      retry.click();
    });
    expect(server.paths().slice(count)).toEqual([`GET ${SHARE}/room`]);
    await act(async () => check.resolve(writable));
    expect(posts().map((call) => call.body)).toEqual([posts()[0]!.body, posts()[0]!.body]);
    expect(screen.textContent).not.toContain(sharingWords.pendingPost);
    expect(screen.querySelector("input")!.value).toBe("");
  });

  it("refreshes an unsent draft for editing without posting it", async () => {
    server.on("GET", `${SHARE}/room`, writable, "offline", writable);
    server.on("POST", `${SHARE}/room`, ok({ messageId: "m-1" }));
    await mount(ReceivedRoom);
    await type("On my way");
    await press(canvasWords.refresh);
    expect(screen.textContent).toContain(sharingWords.unsentPost);
    expect(screen.textContent).not.toContain(sharingWords.pendingPost);
    expect(button(sharingWords.retryPost)).toBeUndefined();
    await press(canvasWords.refresh);
    expect(screen.querySelector("input")!.value).toBe("On my way");
    await type("Arriving soon");
    expect(posts()).toHaveLength(0);
    await press(chatWords.send);
    expect(posts().map((call) => call.body)).toEqual([
      { id: expect.any(String), body: "Arriving soon" },
    ]);
  });

  it("drops a retry when the screen hides or access changes, even if posting later returns", async () => {
    const check = deferred<Answer>();
    await sendThenLock("offline");
    server.on("GET", `${SHARE}/room`, "offline", () => check.promise, writable);
    await show("active");
    await press(sharingWords.retryPost);
    // Both events can arrive before the Room renders again.
    await act(async () => {
      changeState("inactive");
      changeState("active");
    });
    await act(async () => check.resolve(writable));
    expect(posts()).toHaveLength(1);
    server.on(
      "GET",
      `${SHARE}/room`,
      ok({ olderCursor: null, canPost: false, messages: [] }),
      writable,
    );
    await press(sharingWords.retryPost);
    expect(screen.textContent).toContain(sharingWords.roomReadOnly);
    expect(button(sharingWords.retryPost)).toBeUndefined();
    await press(canvasWords.refresh);
    expect(screen.textContent).toContain(sharingWords.pendingPost);
    expect(posts()).toHaveLength(1);
  });

  it("blocks queued presses during Discard and through a confirmed Back, but allows a fresh tap after Cancel", async () => {
    await sendThenLock("offline");
    await show("active");
    const cancel = deferred<boolean>();
    const leave = deferred<boolean>();
    const confirm = vi
      .spyOn(confirmations, "confirm")
      .mockReturnValueOnce(cancel.promise)
      .mockReturnValue(leave.promise);
    const repeat = vi.fn();
    const count = server.calls.length;
    await act(async () => {
      button(chatWords.discard)!.click();
      button(sharingWords.retryPost)!.click();
    });
    expect(posts()).toHaveLength(1);
    expect(server.calls).toHaveLength(count);
    await act(async () => world.back!({ repeat }));
    expect(confirm).toHaveBeenCalledTimes(1);
    await act(async () => cancel.resolve(false));
    expect(posts()).toHaveLength(1);
    await press(sharingWords.retryPost);
    expect(posts()).toHaveLength(2);
    const retry = button(sharingWords.retryPost)!;
    const beforeBack = server.calls.length;
    await act(async () => {
      world.back!({ repeat });
      leave.resolve(true);
      await leave.promise;
      retry.click();
    });
    expect(repeat).toHaveBeenCalledTimes(1);
    expect(server.calls).toHaveLength(beforeBack);
  });

  it.each(["Room", "account"])("ignores a late retry check after switching %s", async (target) => {
    const render = await sendThenLock("offline");
    const check = deferred<Answer>();
    await show("active");
    server.on("GET", `${SHARE}/room`, () => check.promise, writable);
    await press(sharingWords.retryPost);
    const request = server.calls.at(-1)!;
    expect(request.signal.aborted).toBe(false);
    if (target === "Room") {
      world.params = { shareId: "share-2" };
      server.on("GET", "/sync/account/received-canvases/share-2/room", writable);
    } else world.signIn = signIn("another");
    await render();
    expect(request.signal.aborted).toBe(true);
    await type("A different draft");
    await act(async () => check.resolve(writable));
    expect(posts()).toHaveLength(1);
    expect(screen.querySelector("input")!.value).toBe("A different draft");
  });
});

describe("a change to a shared list, when the phone locks right after Save", () => {
  const stamp = { revision: 1, revisionSha256: "a".repeat(64), writeRevision: "b".repeat(64) };
  const field = { fieldId: "name", name: "Name", type: "text", editable: true, reversible: true };
  const table = {
    tableId: "day",
    name: "Market day",
    fields: [field],
    primaryFieldId: "name",
    createFields: [],
    canRead: true,
    canCreate: false,
    canDelete: false,
  };
  const edits = () =>
    server.calls.filter(
      (call) => (call.body as { operation?: string }).operation === "collectionEdit",
    );
  async function saveThenLock(answer: () => Promise<Answer>) {
    let row = { id: "ink", version: 1, values: { name: "Ink" } };
    server.on("POST", `${SHARE}/lists`, async (call: Call) => {
      const { operation, args } = call.body as { operation: string; args: { value: string } };
      if (operation === "collection")
        return ok({ result: { datasetId: "fair", name: "Print fair", tables: [table], ...stamp } });
      if (operation === "collectionEdit") {
        const answered = await answer();
        row = { ...row, version: 2, values: { name: args.value } };
        return answered;
      }
      const page = { status: "ready", rows: [row], files: {}, relations: {}, nextCursor: null };
      return ok({ result: page });
    });
    await mount(ReceivedLists);
    await press("Ink");
    await type("Blue ink");
    await press(collectionWords.save);
    await show("inactive");
  }

  it("still saves it, and shows the list with it on return", async () => {
    const answer = deferred<Answer>();
    await saveThenLock(() => answer.promise);
    expect(edits()[0]!.signal.aborted).toBe(false);
    answer.resolve(ok({ result: { saved: { version: 2, priorValue: "Ink" } } }));
    await settle();
    await show("active");
    expect(screen.textContent).not.toContain(sharingWords.pendingListChange);
    expect(screen.textContent).toContain("Blue ink");
    expect(button(collectionWords.undoLastEdit)).toBeDefined();
    expect(edits()).toHaveLength(1);
  });

  it("offers to try again, with the same key, when no answer came", async () => {
    const lost = deferred<Answer>();
    const answers = [
      () => lost.promise,
      async () => ok({ result: { saved: { version: 2, priorValue: "Ink" } } }),
    ];
    await saveThenLock(() => answers.shift()!());
    lost.resolve("offline");
    await settle();
    await show("active");
    expect(screen.textContent).toContain(sharingWords.pendingListChange);
    await press("Try again");
    expect(edits().map((call) => call.body)).toEqual([edits()[0]!.body, edits()[0]!.body]);
    expect(screen.textContent).toContain("Blue ink");
  });
});
