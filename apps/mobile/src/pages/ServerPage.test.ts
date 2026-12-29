// @vitest-environment jsdom
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { act, createElement as h, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { keptDisk } from "../server/testKeptDisk";
import { editorPool } from "./editorPool";
import type { FromPage, LiveFacts } from "./liveBridge";
import { answer, facts, liveServer, OPEN, pageSide, ready } from "./liveFixtures";
import { createPageDrafts } from "./pageDrafts";
import { withPageClosed } from "./openPages";
import { createScopedEnds } from "./pageLive";
import { PageVersion } from "./PageVersion";
import { ServerPage } from "./ServerPage";

// The signed-in page screen over a server that opens pages. The web view is a stand-in that says what the real one does.

class Page {
  private readonly live = pageSide({ receive: (message) => this.say(message as FromPage) });
  constructor(readonly id: number) {}
  say(message: object) {
    editorPool.message(this.id, JSON.stringify(message));
  }
  readonly scripts: string[] = [];
  injectJavaScript(script: string) {
    this.scripts.push(script);
    if (script.startsWith("window.__dohcPage = ")) this.say({ kind: "painted" });
  }
  report(next: LiveFacts, connection = 1) {
    this.live(connection)({ type: "state", facts: next });
  }
}

const world = vi.hoisted(() => ({
  stores: null as unknown,
  signIn: null as unknown,
  pages: [] as unknown[],
  retry: null as (() => void) | null,
  page: null as unknown,
  read: (value: unknown) => ({
    retry() {},
    state: { value, loading: false, stale: false, problem: null, fromCache: false },
  }),
  alerts: [] as { text: string; onPress?: () => void }[][],
  /** The page whose people the screen asks for. */
  peopleOf: null as string | null,
  /** The pages the screen holds live in the store, by view. */
  heldLive: [] as string[],
  /** The page is in front, and what its store says of the server. */
  visible: true,
  focused: true,
  reach: "answering",
  copied: [] as string[],
  /** What the strip under the header offers. */
  tryAgain: undefined as (() => void) | undefined,
  /** Closes the last question without a button. */
  dismiss: undefined as (() => void) | undefined,
  /** Someone leaves while the screen holds unsent edits. */
  leave: undefined as ((leaving: { repeat: () => void }) => void) | undefined,
  removalBlocked: false,
  alertTitle: "",
  doneInBackground: undefined as (() => void) | undefined,
  submit: undefined as (() => void) | undefined,
  deferSubmit: false,
  preview: false,
  router: { dismiss: vi.fn(), dismissTo: vi.fn() },
  restore: vi.fn(),
  /** The page's menu, by icon. */
  menu: {} as Record<string, () => void>,
  startChange: vi.fn(),
}));

vi.mock("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      _body: string,
      buttons: (typeof world.alerts)[number] = [],
      options?: { onDismiss?: () => void },
    ) => {
      world.alertTitle = title;
      world.alerts.push(buttons);
      world.dismiss = options?.onDismiss;
    },
  },
  PixelRatio: { getFontScale: () => 1 },
  Platform: { OS: "ios" },
  Pressable: () => null,
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({ children }: { children?: ReactNode }) => h("p", null, children),
  View: ({ children }: { children?: ReactNode }) => h("div", null, children),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: {},
  useKeyboardState: (read: (keyboard: object) => unknown) => read({ isVisible: false, height: 0 }),
}));
// Stands in for the web view the pool mounts and shows here (PageEditors.tsx).
vi.mock("react-native-teleport", () => ({
  PortalHost: ({ name }: { name: string }) => {
    useLayoutEffect(() => {
      const page = new Page(Number(name.split("-").at(-1)));
      world.pages.push(page);
      return editorPool.attach(page.id, (script) => page.injectJavaScript(script));
    }, [name]);
    return null;
  },
}));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("../conversation/useVisible", () => ({ useVisible: () => world.visible }));
vi.mock("expo-router", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  const Nothing = () => null;
  const MenuAction = ({ icon, onPress }: { icon: string; onPress: () => void }) => {
    world.menu[icon] = onPress;
    return null;
  };
  const Toolbar = Object.assign(Pass, { Button: Nothing, Menu: Pass, MenuAction });
  return {
    Stack: { Screen: Nothing, Toolbar },
    useIsFocused: () => world.focused,
    useLocalSearchParams: () => ({
      path: "Notes/Plan.md",
      workspace: "ws-1",
      ...(world.preview && { objectId: "obj-1", moment: "older", head: "latest", saved: "123" }),
    }),
    usePreventRemove: (holds: boolean, asked: (leaving: { repeat: () => void }) => void) => {
      world.removalBlocked = holds;
      world.leave = asked;
    },
    useRouter: () => world.router,
  };
});
vi.mock("../../modules/page-scroll-top", () => ({
  PageScrollTop: ({ children }: { children?: ReactNode }) => h("div", null, children),
}));
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => world.stores,
  useSignIn: () => world.signIn,
}));
vi.mock("../AndroidHeader", () => ({}));
vi.mock("../backCloses", () => ({ useBackCloses: () => {} }));
vi.mock("../chats/Workspaces", () => ({
  useShownWorkspaces: () => ({ current: { fileWritesAvailable: true } }),
}));
vi.mock("../collections/DocumentCollectionScreens", () => ({ PropertyEditorSheet: () => null }));
vi.mock("../confirm", () => ({}));
vi.mock("../copy", () => ({
  copyText: (text: string) => void world.copied.push(text),
  useCopiedMark: () => [false, () => {}],
}));
vi.mock("../home/FileNameSheet", () => ({
  // A test may delay confirmation or complete the write under another screen.
  useFileLifecycle: () => {
    const change = (file: {
      guard(): boolean;
      before(): Promise<boolean>;
      onDoneInBackground(): void;
    }) => {
      world.submit = () => {
        if (file.guard()) return;
        void file.before().then((clean) => {
          if (clean) {
            world.startChange();
            world.doneInBackground = file.onDoneInBackground;
          }
        });
      };
      if (!world.deferSubmit) world.submit();
    };
    return { sheet: null, openRename: change, confirmDelete: change };
  },
}));
vi.mock("../icons", () => ({}));
vi.mock("../notices/Toast", () => ({ useShowToast: () => () => {} }));
vi.mock("../notices/ActionPill", () => ({
  ActionPill: ({
    label,
    onPress,
    disabled,
    busy,
  }: {
    label: string;
    onPress(): void;
    disabled?: boolean;
    busy?: boolean;
  }) => h("button", { onClick: onPress, disabled: disabled || busy }, label),
}));
vi.mock("../server/pageVersions", () => ({
  fetchPageVersion: async () => ({ markdown: "Earlier text" }),
}));
vi.mock("./useVersionRestore", () => ({
  useVersionRestore: () => world.restore,
  versionTime: () => "Yesterday",
}));
vi.mock("../openWebLink", () => ({}));
vi.mock("../server/phoneShareLinks", () => ({}));
vi.mock("../server/pictureFiles", () => ({ createPictureCache: () => ({ close() {} }) }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../workspace/ListStates", () => ({
  NoWorkspace: () => null,
  ScreenFailure: (props: { text: string; cause?: string; onRetry?: () => void }) => {
    world.retry = props.onRetry ?? null;
    return h("div", null, h("p", null, props.text), h("p", null, props.cause));
  },
  useWorkspaceGap: () => null,
}));
vi.mock("../workspace/useView", async () => {
  const { views } = await import("../server/workspaceData");
  const collections = world.read([]);
  return {
    useFeed: () => ({ state: { reach: world.reach } }),
    useKeptContentProblem: () => null,
    useProblemText: () => () => "",
    useView: (view: unknown) => (view === views.documentCollections ? collections : world.page),
  };
});
vi.mock("./documentActions", () => ({}));
vi.mock("./editorFile", () => ({
  cachedEditorHtmlUri: () => "file://editor",
  editorHtmlUri: async () => "file://editor",
  isOutOfSpace: () => false,
}));
vi.mock("./pagePeople", () => ({
  usePagePeople: (_signIn: unknown, _data: unknown, objectId: string | null) => {
    world.peopleOf = objectId;
    return null;
  },
}));
vi.mock("./FileCommentsSheet", () => ({ FileCommentsSheet: () => null }));
vi.mock("./pageParts", () => ({
  explanationOf: (key: string) => key,
  labelOf: () => "",
  Mark: () => null,
  PageLoading: () => null,
  pageStyles: {},
  Strip: ({ text, onAction }: { text: string; onAction?: () => void }) => {
    world.tryAgain = onAction;
    return h("p", null, text);
  },
}));

let server: ReturnType<typeof liveServer>;
let screen: HTMLElement;
let unmount: () => Promise<void>;
let draw: () => Promise<void>;
let drafts: ReturnType<typeof createPageDrafts>;

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server = liveServer(ready(), ready());
  world.pages = [];
  world.startChange.mockClear();
  world.doneInBackground = undefined;
  world.submit = undefined;
  world.deferSubmit = false;
  world.preview = false;
  world.router.dismiss.mockClear();
  world.router.dismissTo.mockClear();
  world.restore.mockReset();
  world.alertTitle = "";
  world.signIn = {
    client: server.client,
    isCurrent: () => true,
    origin: "https://example.test",
    userId: "someone",
  };
  world.page = world.read({ kind: "page", markdown: "Hello", objectId: "obj-1" });
  world.alerts = [];
  world.visible = true;
  world.focused = true;
  world.copied = [];
  world.reach = "answering";
  drafts = createPageDrafts({ store: keptDisk().launch(), held: () => false });
  world.stores = {
    pageDrafts: drafts,
    data: {
      workspaceId: "ws-1",
      instance: 1,
      isOpen: () => true,
      holdLive({ id }: { id: string }) {
        world.heldLive.push(id);
        return () => void world.heldLive.splice(world.heldLive.indexOf(id), 1);
      },
    },
    livePages: createScopedEnds(),
  };
  screen = document.createElement("div");
  const root = createRoot(screen);
  unmount = () => act(async () => root.unmount());
  draw = () => act(async () => root.render(h(world.preview ? PageVersion : ServerPage)));
  await draw();
});
afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The page's web view, drawn, with its live session open. */
async function editing() {
  await settle();
  const page = world.pages.at(-1) as Page;
  await act(async () => page.say({ kind: "started" }));
  await settle();
  await act(async () => server.latest().open());
  await act(async () => page.report(facts("live")));
  return page;
}
/** The system ends the web view's process. */
const end = async (page: Page) => {
  await act(async () => editorPool.lost(page.id));
  await settle();
};

it("asks who else is here only while the page is live and not deleted", async () => {
  await settle();
  expect(world.peopleOf).toBeNull();
  const page = await editing();
  expect(world.peopleOf).toBe("obj-1");
  world.page = world.read({ kind: "missing", last: "Hello" });
  await act(async () => page.report(facts("live", 1)));
  expect(world.peopleOf).toBeNull();
  world.page = world.read({ kind: "page", markdown: "Hello", objectId: "obj-1" });
  await act(async () => page.report(facts("live")));
  expect(world.peopleOf).toBe("obj-1");
  await act(async () => server.latest().close());
  expect(world.peopleOf).toBeNull();
});

it("holds the page live in the store until the connection is lost or the page closes", async () => {
  await settle();
  expect(world.heldLive).toEqual([]);
  let page = await editing();
  expect(world.heldLive).toEqual(["page:Notes/Plan.md"]);
  await act(async () => page.report(facts("live", 1)));
  expect(world.heldLive).toEqual(["page:Notes/Plan.md"]);
  await act(async () => server.latest().close());
  expect(world.heldLive).toEqual([]);

  // The system ends the web view, and Try again opens the page live once more.
  await end(page);
  await act(async () => world.retry?.());
  page = await editing();
  expect(world.heldLive).toEqual(["page:Notes/Plan.md"]);
  await unmount();
  expect(world.heldLive).toEqual([]);
});

it("says the latest edits may be lost when the system ends an editor that still held some", async () => {
  const page = await editing();
  await act(async () => page.report(facts("live", 1)));
  await end(page);
  expect(screen.textContent).toBe(documentWords.couldntOpen + documentWords.editsMayBeLost);

  // Try again opens a new editor, which held nothing.
  await act(async () => world.retry?.());
  const next = await editing();
  expect(next.id).not.toBe(page.id);
  await end(next);
  expect(screen.textContent).toBe(documentWords.couldntOpen);
});

it("says nothing of edits when the server had them all", async () => {
  const page = await editing();
  await act(async () => page.report(facts("live", 1)));
  await act(async () => page.report(facts("live")));
  await end(page);
  expect(screen.textContent).toBe(documentWords.couldntOpen);
});

const draft = {
  lineage: "claim-1",
  updates: ["AAA="],
  seen: "AAA=",
  markdown: "Hello there",
  refused: false,
};
/** The page tells the app what the server hasn't confirmed. */
const keep = (page: Page) =>
  act(async () => page.say({ kind: "keep", n: 1, draft, restored: [], setAside: [] }));

it("gives the next editor the edits the last one still held", async () => {
  const page = await editing();
  await act(async () => page.report(facts("live", 1)));
  await keep(page);
  await end(page);
  await act(async () => world.retry?.());
  const next = await editing();
  await settle();
  const offered = next.scripts.find((script) => script.startsWith("window.__dohcRestore"));
  expect(offered).toContain('"lineage":"claim-1","updates":["AAA="]');
  expect(world.alerts).toEqual([]);
});

it("asks about edits kept for a page that no longer opens, and deletes them only on Discard", async () => {
  const session = drafts.open(world.signIn as SignIn, "ws-1", "obj-1");
  session.keep({ ...draft, path: "Notes/Plan.md" });
  session.end();
  await unmount();
  world.page = world.read({ kind: "missing" });
  const again = document.createElement("div");
  const root = createRoot(again);
  unmount = () => act(async () => root.unmount());
  await act(async () => root.render(h(ServerPage)));
  await settle();
  expect(world.alerts.map((buttons) => buttons.map(({ text }) => text))).toEqual([
    [confirmWords.cancel, documentWords.copyAsMarkdown, documentWords.discardEdits],
  ]);
  const signIn = world.signIn as SignIn;
  expect(await drafts.count(signIn)).toBe(1);
  await act(async () => world.alerts[0]!.at(-1)!.onPress?.());
  expect(await drafts.count(signIn)).toBe(0);
});

describe.each(["restored", "changed"] as const)("a version restore that returns %s", (kind) => {
  async function begin() {
    world.preview = true;
    await draw();
    let finish!: () => void;
    world.restore.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ kind });
      }),
    );
    const [copy, restore] = screen.querySelectorAll("button");
    await act(async () => restore!.click());
    expect(restore!.disabled).toBe(true);
    return { finish, copy: copy!, restore: restore! };
  }

  it("leaves a newer screen alone and keeps the preview available to copy", async () => {
    const { finish, copy, restore } = await begin();
    world.focused = false;
    await draw();
    await act(async () => finish());
    world.focused = true;
    await draw();
    expect(world.router.dismiss).not.toHaveBeenCalled();
    expect(world.router.dismissTo).not.toHaveBeenCalled();
    expect(screen.textContent).toContain(
      kind === "restored" ? documentWords.versionRestored : documentWords.versionChanged,
    );
    expect(restore.disabled).toBe(true);
    await act(async () => {
      restore.click();
      copy.click();
    });
    expect(world.restore).toHaveBeenCalledOnce();
    expect(world.copied).toEqual(["Earlier text"]);
  });

  it("returns to the page or refreshed list when still in front", async () => {
    const { finish } = await begin();
    await act(async () => finish());
    if (kind === "restored") expect(world.router.dismiss).toHaveBeenCalledWith(2);
    else
      expect(world.router.dismissTo).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: "/page-versions" }),
      );
  });
});

describe("reconnecting by itself", () => {
  const asks = () => server.server.paths().filter((path) => path === OPEN).length;
  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const drop = () => act(async () => server.latest().close());
  const show = (visible: boolean) => {
    world.visible = visible;
    return draw();
  };
  const reach = (next: string) => {
    world.reach = next;
    return draw();
  };
  /** A page that was live for a minute, on a clock the test moves. */
  async function steady() {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const page = await editing();
    vi.useFakeTimers();
    await wait(60_000);
    expect(asks()).toBe(1);
    return page;
  }
  /** The next connection opens, and its page is live. */
  async function liveAgain(page: Page) {
    await act(async () => server.latest().open());
    await act(async () => page.report(facts("live"), server.sockets.length));
    expect(world.heldLive).toEqual(["page:Notes/Plan.md"]);
  }

  it("keeps the page's identity when checking a pause before the first connection", async () => {
    await unmount();
    const paused = answer({ status: "refused", reason: "paused", objectId: "original" });
    server.server.on("POST", "/sync/ws-1/ops/openPage", paused, ready());
    world.page = world.read({ kind: "page", markdown: "Earlier file", objectId: "original" });
    const root = createRoot(screen);
    unmount = () => act(async () => root.unmount());
    draw = () => act(async () => root.render(h(ServerPage)));
    await draw();
    const page = world.pages.at(-1) as Page;
    await act(async () => page.say({ kind: "started" }));
    expect(screen.textContent).toBe("readOnlyPaused");
    // The feed can replace the file without changing the text or remounting the editor.
    world.page = world.read({ kind: "page", markdown: "Earlier file", objectId: "replacement" });
    await draw();
    expect(screen.textContent).toBe("readOnlyRefused");
    expect(world.tryAgain).toBeUndefined();
    world.page = world.read({ kind: "page", markdown: "Earlier file", objectId: "original" });
    await draw();
    const sockets = server.sockets.length;
    await act(async () => world.tryAgain!());
    expect(server.server.calls.at(-1)?.body).toMatchObject({ expectedObjectId: "original" });
    expect(server.sockets).toHaveLength(sockets);
    expect(screen.textContent).toBe("readOnlyRefused");
  });

  it("explains a paused page and checks again only when asked", async () => {
    const page = await steady();
    const paused = answer({ status: "refused", reason: "paused", objectId: "obj-1" });
    server.server.on("POST", "/sync/ws-1/ops/openPage", paused, paused, ready());
    await drop();
    await act(async () => page.report(facts("disconnected")));
    await wait(60_000);
    expect(asks()).toBe(2);
    expect(screen.textContent).toBe("readOnlyPaused");
    await act(async () => world.tryAgain!());
    expect(server.server.calls.at(-1)?.body).toMatchObject({ expectedObjectId: "obj-1" });
    expect(screen.textContent).toBe("readOnlyPaused");
    expect(server.sockets).toHaveLength(1);
    await act(async () => world.tryAgain!());
    await liveAgain(page);
    expect(screen.textContent).toBe("");
  });

  it("asks nothing while hidden, and once on return", async () => {
    const page = await steady();
    await show(false);
    await drop();
    await reach("offline");
    await reach("answering");
    await wait(10 * 60_000);
    expect(asks()).toBe(1);
    await show(true);
    await wait(1_000);
    expect(asks()).toBe(2);
    await liveAgain(page);
  });

  it("drops a wait when the page is hidden", async () => {
    await steady();
    await drop();
    await wait(500);
    await show(false);
    await wait(60_000);
    expect(asks()).toBe(1);
  });

  it("asks once when the server answers again before the wait is over", async () => {
    const page = await steady();
    await reach("offline");
    await drop();
    await wait(500);
    await reach("answering");
    expect(asks()).toBe(2);
    await liveAgain(page);
    await wait(60_000);
    expect(asks()).toBe(2);
  });

  it("asks nothing after the page closes", async () => {
    await steady();
    await drop();
    await unmount();
    await wait(60_000);
    expect(asks()).toBe(1);
  });

  describe.each([
    ["rename", "pencil"],
    ["delete", "trash"],
  ])("%s while editing", (_change, icon) => {
    it.each(["before submit", "during shutdown", "before start", "before reply", "after reply"])(
      "never opens a replacement that arrives %s",
      async (arrival) => {
        const page = await steady();
        world.deferSubmit = true;
        await act(async () => world.menu[icon]!());
        const replace = async (when: string) => {
          if (arrival !== when) return;
          world.page = world.read({ kind: "page", markdown: "Replacement", objectId: "obj-2" });
          await draw();
        };
        const scripts = () => (world.pages as Page[]).flatMap((entry) => entry.scripts).join("");
        await replace("before submit");
        await act(async () => world.submit!());
        await replace("during shutdown");
        expect(world.pages.at(-1)).toBe(page);
        expect(world.startChange).not.toHaveBeenCalled();
        expect(screen.textContent).not.toContain(documentWords.noLongerAvailable);
        await act(async () => page.report(facts("disconnected")));
        expect(world.startChange).toHaveBeenCalledOnce();
        const next = world.pages.at(-1) as Page;
        expect(next).not.toBe(page);
        await replace("before start");
        await act(async () => next.say({ kind: "started" }));
        expect(next.scripts.join("")).toContain("Hello");
        world.focused = false;
        await draw();
        await replace("before reply");
        expect(scripts()).not.toContain("Replacement");
        // The file operation invalidates the path before notifying this screen.
        if (arrival === "after reply") {
          const previous = world.read({ kind: "page", markdown: "Hello", objectId: "obj-1" });
          world.page = { ...previous, state: { ...previous.state, stale: true, loading: true } };
          await draw();
        }
        await act(async () => world.doneInBackground!());
        await replace("after reply");
        world.focused = true;
        await draw();
        await wait(5_000);
        expect(asks()).toBe(1);
        expect(scripts()).not.toContain("Replacement");
        if (icon === "pencil")
          expect(screen.textContent).toContain(documentWords.noLongerAvailable);
        else {
          expect(world.pages.at(-1)).toBe(next);
          world.page = world.read({
            kind: "page",
            markdown: "Restored elsewhere",
            objectId: "obj-1",
          });
          await draw();
          await wait(1);
          expect(asks()).toBe(2);
          expect(scripts()).toContain("Restored elsewhere");
          expect(scripts()).not.toContain("Replacement");
        }
      },
    );

    it("holds Back after a clean report until the socket closes", async () => {
      const page = await steady();
      const socket = server.latest();
      const close = socket.close.bind(socket);
      vi.spyOn(socket, "close").mockImplementation(() => {});
      await act(async () => world.menu[icon]!());
      await act(async () => page.report(facts("disconnected")));
      expect(world.removalBlocked).toBe(true);
      const repeat = vi.fn();
      await act(async () => world.leave!({ repeat }));
      expect(world.alertTitle).toBe(documentWords.checkingEdits);
      expect(repeat).not.toHaveBeenCalled();
      await act(async () => close());
      expect(world.removalBlocked).toBe(false);
      expect(world.startChange).toHaveBeenCalledOnce();
    });

    it("keeps the editor and resumes reconnect if the last report contains typing", async () => {
      const page = await steady();
      await act(async () => world.menu[icon]!());
      expect(server.latest().closed).toBe(true);
      await act(async () => world.tryAgain!());
      expect(asks()).toBe(1);
      await act(async () => page.report(facts("disconnected", 1)));
      expect(world.startChange).not.toHaveBeenCalled();
      expect(world.pages.at(-1)).toBe(page);
      await wait(1_000);
      expect(asks()).toBe(2);
    });

    it("starts after a clean report and suppresses reconnect", async () => {
      const page = await steady();
      await drop();
      await act(async () => page.report(facts("disconnected")));
      await act(async () => world.menu[icon]!());
      expect(world.startChange).toHaveBeenCalledOnce();
      await wait(60_000);
      expect(asks()).toBe(1);
    });
  });

  it("keeps Back from losing delayed typing while Undo stops the provider", async () => {
    const page = await steady();
    const change = vi.fn(async () => true);
    const repeat = vi.fn();
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = withPageClosed({ workspaceId: "ws-1", path: "Notes/Plan.md" }, change);
    });
    expect(world.removalBlocked).toBe(true);
    await act(async () => world.leave!({ repeat }));
    expect(world.alertTitle).toBe(documentWords.checkingEdits);
    expect(repeat).not.toHaveBeenCalled();
    await act(async () => page.report(facts("disconnected", 1)));
    expect(await pending).toBe("unsent");
    expect(change).not.toHaveBeenCalled();
    expect(world.pages.at(-1)).toBe(page);
    expect(world.removalBlocked).toBe(true);
    await act(async () => world.leave!({ repeat }));
    expect(world.alertTitle).toBe(documentWords.unsentTitle);
    expect(world.alerts.at(-1)!.map(({ text }) => text)).toContain(documentWords.copyAsMarkdown);
  });

  it("labels the saved copy and retries the read if both refresh and live reopen fail", async () => {
    const page = await steady();
    const retry = vi.fn();
    const change = async () => {
      const old = world.read({ kind: "page", markdown: "Hello", objectId: "obj-1" });
      world.page = { retry, state: { ...old.state, stale: true, problem: "offline" } };
    };
    await act(async () => {
      const pending = withPageClosed({ workspaceId: "ws-1", path: "Notes/Plan.md" }, change);
      page.report(facts("disconnected"));
      await pending;
    });
    await draw();
    const next = world.pages.at(-1) as Page;
    await act(async () => next.say({ kind: "started" }));
    await wait(1);
    await drop();
    expect(next.scripts.join("")).toContain("Hello");
    expect(screen.textContent).toContain(documentWords.stalePage);
    await act(async () => world.tryAgain!());
    expect(retry).toHaveBeenCalledOnce();
    expect(asks()).toBe(3);
    const loading = world.read({ kind: "page", markdown: "Hello", objectId: "obj-1" });
    world.page = { ...loading, state: { ...loading.state, stale: true, loading: true } };
    await draw();
    expect(screen.textContent).toContain(documentWords.checkingPage);
    expect(world.tryAgain).toBeUndefined();
    // A replacement editor starts numbering its own connections from one.
    await act(async () => server.latest().open());
    await act(async () => next.report(facts("live"), 2));
    expect(screen.textContent).not.toContain(documentWords.stalePage);
  });

  it("never paints cached text in the replacement editor while a restore reads and live reopening fails", async () => {
    const page = await steady();
    let finish!: () => void;
    const reading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const change = vi.fn(() => reading);
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = withPageClosed({ workspaceId: "ws-1", path: "Notes/Plan.md" }, change);
    });
    expect(change).not.toHaveBeenCalled();
    await act(async () => page.report(facts("disconnected")));
    expect(change).toHaveBeenCalledOnce();
    const next = world.pages.at(-1) as Page;
    expect(next).not.toBe(page);
    await act(async () => next.say({ kind: "started" }));
    expect(next.scripts.join("")).not.toContain("Hello");
    world.page = world.read({ kind: "page", markdown: "Fresh text", objectId: "obj-1" });
    await draw();
    await act(async () => {
      finish();
      await pending;
    });
    await wait(1);
    expect(asks()).toBe(2);
    await drop();
    expect(next.scripts.join("")).toContain("Fresh text");
    expect(next.scripts.join("")).not.toContain("Hello");
  });

  /** A page whose drop left an edit unsent, and someone leaving it. */
  async function leaving(repeat = () => {}) {
    const page = await steady();
    await act(async () => page.report(facts("live", 1)));
    await drop();
    await act(async () => world.leave!({ repeat }));
    return page;
  }
  it.each([
    ["Cancel", () => world.alerts.at(-1)![0]!.onPress!()],
    ["closing it", () => world.dismiss!()],
  ])(
    "asks nothing while the discard question is open, and goes on after %s",
    async (_way, close) => {
      await leaving();
      await wait(10 * 60_000);
      expect(asks()).toBe(1);
      await act(async () => close());
      await wait(1_000);
      expect(asks()).toBe(2);
    },
  );

  it("gives up a try on its way when the discard question opens, and sends nothing after Discard", async () => {
    server.server.on("POST", "/sync/ws-1/ops/openPage", answer({ status: "preparing" }));
    const page = await steady();
    await act(async () => page.report(facts("live", 1)));
    await drop();
    await wait(1_000);
    const asked = asks();
    expect(asked).toBeGreaterThan(1);
    let left = false;
    await act(async () => world.leave!({ repeat: () => void (left = true) }));
    await wait(10 * 60_000);
    expect(asks()).toBe(asked);
    await act(async () => world.alerts.at(-1)!.at(-1)!.onPress!());
    expect(left).toBe(true);
    expect(server.sockets).toHaveLength(1);
  });

  it("keeps the strip and the mark through its own tries, until the page is live again", async () => {
    const page = await steady();
    const texts = new Set<string | null>();
    const watched = new MutationObserver(() => void texts.add(screen.textContent));
    server.server.on("POST", "/sync/ws-1/ops/openPage", answer({ status: "preparing" }), ready());
    await drop();
    const lost = screen.textContent;
    expect(lost).toBe("readOnlyOffline");
    watched.observe(screen, { childList: true, subtree: true, characterData: true });
    await wait(1_000);
    expect(asks()).toBe(2);
    expect(screen.textContent).toBe(lost);
    await wait(500);
    expect(server.sockets).toHaveLength(2);
    await act(async () => server.latest().open());
    expect(screen.textContent).toBe(lost);
    expect(texts.size).toBe(0);
    await act(async () => page.report(facts("live"), 2));
    expect(screen.textContent).toBe("");
    watched.disconnect();
  });

  it("takes the strip away on a tap, also one during its own try", async () => {
    server.server.on("POST", "/sync/ws-1/ops/openPage", answer({ status: "preparing" }));
    await steady();
    await drop();
    await wait(1_000);
    expect(screen.textContent).not.toBe("");
    await act(async () => world.tryAgain!());
    expect(screen.textContent).toBe("");
  });

  it("reconnects after each of four outages while someone types", async () => {
    const page = await steady();
    for (let outage = 1; outage <= 4; outage++) {
      await wait(10 * 60_000);
      // The newest edit is on its way when the connection drops.
      await act(async () => page.report(facts("live", 1), outage));
      await drop();
      await wait(1_000);
      expect(asks()).toBe(1 + outage);
      await act(async () => server.latest().open());
      await act(async () => page.report(facts("live", 1), 1 + outage));
      await act(async () => page.report(facts("live"), 1 + outage));
    }
  });

  it.each([
    ["the discard question opens", () => act(async () => world.leave!({ repeat() {} }))],
    ["the page is hidden", () => show(false)],
  ])("closes its own connection when %s before the page is live on it", async (_what, pause) => {
    const page = await steady();
    await act(async () => page.report(facts("live", 1)));
    await drop();
    await wait(1_000);
    await act(async () => server.latest().open());
    expect(server.sockets).toHaveLength(2);
    expect(server.latest().closed).toBe(false);
    await pause();
    expect(server.latest().closed).toBe(true);
    await wait(10 * 60_000);
    expect(asks()).toBe(2);
  });

  it("keeps a connection the page is already live on when the discard question opens", async () => {
    const page = await steady();
    await drop();
    await wait(1_000);
    await liveAgain(page);
    await act(async () => page.report(facts("live", 1), 2));
    await act(async () => world.leave!({ repeat() {} }));
    expect(server.latest().closed).toBe(false);
  });

  const press = (label: string) =>
    act(async () => world.alerts.at(-1)!.find(({ text }) => text === label)!.onPress!());

  it("sends nothing while a slow Copy is on its way, nor after it", async () => {
    let left = false;
    const page = await leaving(() => void (left = true));
    await press(documentWords.copyAsMarkdown);
    await wait(30_000);
    expect([asks(), left]).toEqual([1, false]);
    await act(async () => page.say({ kind: "markdown", markdown: "Hello there" }));
    expect([world.copied, left]).toEqual([["Hello there"], true]);
    await wait(30_000);
    expect(asks()).toBe(1);
  });

  it("sends nothing while a second Copy waits after the first never answered", async () => {
    let left = false;
    const page = await leaving();
    await press(documentWords.copyAsMarkdown);
    await act(async () => world.leave!({ repeat: () => void (left = true) }));
    await press(documentWords.copyAsMarkdown);
    await wait(30_000);
    expect([asks(), left]).toEqual([1, false]);
    await act(async () => page.say({ kind: "markdown", markdown: "Hello there" }));
    expect(left).toBe(true);
  });

  it("reconnects again when another export takes the place of the Copy", async () => {
    await leaving();
    await press(documentWords.copyAsMarkdown);
    await wait(30_000);
    expect(asks()).toBe(1);
    await act(async () => world.menu["square.and.arrow.up"]!());
    await wait(1_000);
    expect(asks()).toBe(2);
  });

  it("reconnects by itself again after the web view ended during the Copy", async () => {
    const page = await leaving();
    await press(documentWords.copyAsMarkdown);
    await wait(30_000);
    expect(asks()).toBe(1);
    await act(async () => editorPool.lost(page.id));
    await act(async () => world.retry!());
    await wait(100);
    const next = world.pages.at(-1) as Page;
    expect(next.id).not.toBe(page.id);
    await act(async () => next.say({ kind: "started" }));
    await wait(100);
    expect(asks()).toBe(2);
    await act(async () => server.latest().open());
    await act(async () => next.report(facts("live")));
    await wait(60_000);
    await drop();
    await wait(1_000);
    expect(asks()).toBe(3);
  });

  const comeBack = async () => {
    world.focused = false;
    await show(false);
    world.focused = true;
    await show(true);
  };

  it.each([
    ["Discard and Try again", documentWords.discardEdits, () => act(async () => world.tryAgain!())],
    ["a Copy that never answers and a return", documentWords.copyAsMarkdown, comeBack],
  ])("reconnects by itself again after a stopped way out, with %s", async (_what, way, back) => {
    const page = await leaving();
    await press(way);
    await wait(30_000);
    expect(asks()).toBe(1);
    await back();
    await wait(1_000);
    expect(asks()).toBe(2);
    await liveAgain(page);
    await wait(60_000);
    await drop();
    await wait(1_000);
    expect(asks()).toBe(3);
  });

  it("sends no discarded edit by itself when the person comes back after a stopped way out", async () => {
    await leaving();
    await press(documentWords.discardEdits);
    await comeBack();
    await wait(10 * 60_000);
    expect(asks()).toBe(1);
    await act(async () => world.tryAgain!());
    expect(asks()).toBe(2);
  });

  it("sends nothing while a second discard question is open and Android closes the first", async () => {
    await leaving();
    const closeFirst = world.dismiss!;
    await act(async () => world.leave!({ repeat() {} }));
    await act(async () => closeFirst());
    await wait(30_000);
    expect(asks()).toBe(1);
    await act(async () => world.dismiss!());
    await wait(1_000);
    expect(asks()).toBe(2);
  });
});
