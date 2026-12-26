import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({}));
import { collectBlockedDohcOrigins } from "../security/dohcOrigins";
import { createBrowserAutomation } from "./browserAutomation";
import { keyEvents } from "./browserPage";
import { SessionControl } from "./browserSessionControl";
import type { BrowserViewEntry } from "./browserViews";

afterEach(() => {
  vi.useRealTimers();
});

const DOHC = "https://drive.dohc.computer";
const UNAVAILABLE = "This web address is not available for browser automation.";
const STALE = "Snapshot is out of date; take a fresh snapshot.";
const NOT_OPEN = "No matching canvas browser is open.";
type Responses = Record<string, (params: Record<string, unknown>) => unknown>;

function fakeGuest(url: string, responses: Responses = {}) {
  const tools = Object.assign(new EventEmitter(), {
    attached: false,
    attach: vi.fn(() => void (tools.attached = true)),
    detach: vi.fn(() => void (tools.attached = false)),
    isAttached: () => tools.attached,
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (!tools.attached) throw Error("not attached");
      return responses[method]?.(params) ?? {};
    }),
  });
  const guest = Object.assign(new EventEmitter(), {
    url,
    loading: false,
    focused: true,
    debugger: tools,
    isDestroyed: () => false,
    getURL: () => guest.url,
    getTitle: () => "Page",
    isLoading: () => guest.loading,
    isDevToolsOpened: () => false,
    isFocused: () => guest.focused,
    stop: vi.fn(),
    // Loads at once unless a redirect the test names is refused first.
    redirect: undefined as string | undefined,
    loadURL: vi.fn(async (next: string) => {
      guest.emit("did-start-navigation", { url: next, isMainFrame: true, isSameDocument: false });
      guest.loading = true;
      await Promise.resolve();
      let refused = false;
      if (guest.redirect) {
        const details = {
          url: guest.redirect,
          isMainFrame: true,
          preventDefault: () => (refused = true),
        };
        guest.emit("will-redirect", details);
      }
      if (!refused) {
        guest.url = guest.redirect ?? next;
        guest.emit("did-navigate");
        guest.emit("dom-ready");
      }
      guest.loading = false;
    }),
  });
  return guest;
}
type FakeGuest = ReturnType<typeof fakeGuest>;
type Ask = { kind: string; placementId?: string | undefined };

function fixture(idleDetachMs = 1_000) {
  const list: BrowserViewEntry[] = [];
  const owner = { id: 1 };
  let rule = (_entry: BrowserViewEntry, _url: string) => false;
  const views = {
    guard: (next: typeof rule) => void (rule = next),
    entries: () => list,
    close: vi.fn((entry: BrowserViewEntry) => {
      entry.closed = true;
      entry.control.close();
    }),
    send: vi.fn(),
    synthetic: vi.fn(
      async (entry: BrowserViewEntry, event: string | null, run: () => Promise<unknown>) => {
        entry.lastPress = undefined;
        if (event) entry.synthetic.push(event);
        try {
          return await run();
        } finally {
          entry.synthetic = entry.synthetic.filter((pending) => pending !== event);
        }
      },
    ),
    // The window places a new page as "placed", and shows or focuses one already there.
    ask: vi.fn(async (_owner: unknown, request: Ask, _signal: AbortSignal) => {
      return request.placementId ?? "placed";
    }),
  };
  const add = (guest: FakeGuest, placementId = "card", workspaceId = "w") => {
    const entry = {
      owner,
      workspaceId,
      canvasId: "canvas",
      viewId: `view-${placementId}`,
      placementId,
      profile: "default",
      guest,
      closed: false,
      failed: null,
      crashed: false,
      lastRequestedUrl: guest.url,
      control: new SessionControl(),
      synthetic: [],
    } as unknown as BrowserViewEntry;
    list.push(entry);
    // As the view's own navigation handler applies the driver's rule.
    for (const name of ["will-navigate", "will-redirect"])
      guest.on(name, (details: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
        if (rule(entry, details.url)) details.preventDefault();
        else if (details.isMainFrame) entry.lastRequestedUrl = details.url;
      });
    return entry;
  };
  let window: unknown = owner;
  const automation = createBrowserAutomation({
    views: views as unknown as Parameters<typeof createBrowserAutomation>[0]["views"],
    findWorkspaceWindow: () => window as Electron.WebContents | undefined,
    blockedOrigins: () => collectBlockedDohcOrigins({ workspaces: [] }),
    idleDetachMs,
    pollMs: 1,
  });
  const inputs = (guest: FakeGuest) =>
    guest.debugger.sendCommand.mock.calls.filter(([method]) => method.startsWith("Input."));
  return { automation, views, add, list, owner, inputs, noWindow: () => (window = undefined) };
}
const target = { workspaceId: "w", agentId: "agent", placementId: "card" };

function snapshotResponses(guest: () => FakeGuest, frames: object[] = []): Responses {
  const value = (v: unknown) => ({ value: v });
  return {
    "Page.getFrameTree": () => ({
      frameTree: { frame: { id: "main", url: guest().url }, childFrames: frames },
    }),
    "Accessibility.getFullAXTree": () => ({
      nodes: [
        {
          nodeId: "1",
          role: value("RootWebArea"),
          name: value("Shop"),
          childIds: ["2"],
          backendDOMNodeId: 10,
          frameId: "main",
        },
        {
          nodeId: "2",
          parentId: "1",
          role: value("button"),
          name: value("Buy"),
          backendDOMNodeId: 20,
        },
      ],
    }),
    "DOM.getDocument": () => ({ root: { nodeId: 1, backendNodeId: 5, nodeName: "#document" } }),
    "DOM.getBoxModel": () => ({ model: { content: [10, 10, 30, 10, 30, 20, 10, 20] } }),
    // As Chrome does, it takes exactly one kind of node id.
    "DOM.resolveNode": (params) => {
      if ("nodeId" in params === "backendNodeId" in params)
        throw Error("Either nodeId or backendNodeId must be specified.");
      return { object: { objectId: "doc" } };
    },
    "Runtime.callFunctionOn": (params) => ({
      result: { value: (params.arguments as { value: unknown }[])[0]?.value === "Thanks" },
    }),
  };
}
function page(url = "https://example.com/", frames: object[] = []) {
  const guest: FakeGuest = fakeGuest(
    url,
    snapshotResponses(() => guest, frames),
  );
  return guest;
}

it("lists only pages an agent may see, and opens a new one through the workspace window", async () => {
  const f = fixture();
  f.add(fakeGuest("https://example.com/"), "card");
  f.add(fakeGuest(`${DOHC}/files`), "drive");
  f.add(fakeGuest("https://elsewhere.example/"), "other", "w2");
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toEqual([
    expect.objectContaining({
      placementId: "card",
      url: "https://example.com/",
      control: { owner: "none", ownedByCaller: false, generation: 0 },
      authPromptPending: false,
    }),
  ]);
  const open = { workspaceId: "w", agentId: "agent", canvasId: "canvas" };
  await expect(f.automation.open({ ...open, url: `${DOHC}/` })).rejects.toThrow(UNAVAILABLE);
  await expect(f.automation.open({ ...open, url: "file:///etc/passwd" })).rejects.toThrow(
    UNAVAILABLE,
  );
  const fresh = fakeGuest("");
  f.views.ask.mockImplementationOnce(async () => {
    setTimeout(() => {
      f.add(fresh, "placed");
      fresh.loading = true;
      setTimeout(() => ((fresh.url = "https://new.example/"), (fresh.loading = false)), 5);
    }, 5);
    return "placed";
  });
  const opened = await f.automation.open({
    ...open,
    url: "https://new.example/",
    profile: "incognito",
  });
  expect(f.views.ask).toHaveBeenCalledWith(
    f.owner,
    {
      kind: "host-open",
      workspaceId: "w",
      canvasId: "canvas",
      url: "https://new.example/",
      profile: "incognito",
      placementId: undefined,
    },
    expect.any(AbortSignal),
  );
  expect(opened).toMatchObject({ placementId: "placed", url: "https://new.example/" });
  expect(opened.control).toMatchObject({ owner: "agent", ownedByCaller: true });
  // An address on a page already open loads there instead, once the window shows it.
  await f.automation.open({ ...open, placementId: "placed", url: "https://new.example/next" });
  expect(fresh.loadURL).toHaveBeenCalledWith("https://new.example/next");
  expect(f.views.ask.mock.calls.map(([, request]) => request.kind)).toEqual([
    "host-open",
    "host-open",
  ]);
  // A window that can't show the canvas answers at once.
  f.views.ask.mockRejectedValueOnce(Error("This canvas is not open in dohc."));
  await expect(f.automation.open({ ...open, url: "https://x.example/" })).rejects.toThrow(
    "This canvas is not open in dohc.",
  );
  f.noWindow();
  await expect(f.automation.open({ ...open, url: "https://x.example/" })).rejects.toThrow(
    "Open this workspace window in dohc to open a canvas browser.",
  );
});

it("refuses a redirect to a dohc server, and treats a page on one as closed", async () => {
  const f = fixture();
  const guest = fakeGuest("https://example.com/");
  f.add(guest);
  guest.redirect = `${DOHC}/login`;
  await expect(f.automation.navigate({ ...target, url: "https://example.com/go" })).rejects.toThrow(
    UNAVAILABLE,
  );
  expect(guest.url).toBe("https://example.com/");
  guest.redirect = undefined;
  await f.automation.navigate({
    ...target,
    url: "https://example.com/next",
    waitUntil: "domcontentloaded",
  });
  expect(guest.url).toBe("https://example.com/next");
  expect(f.views.ask).toHaveBeenLastCalledWith(
    f.owner,
    expect.objectContaining({ kind: "host-focus", placementId: "card", focus: false }),
    expect.any(AbortSignal),
  );
  guest.url = `${DOHC}/files`;
  await expect(f.automation.snapshot(target)).rejects.toThrow(NOT_OPEN);
  await expect(f.automation.act({ ...target, kind: "press", key: "Enter" })).rejects.toThrow(
    NOT_OPEN,
  );
  await expect(f.automation.wait({ ...target, kind: "load" })).rejects.toThrow(NOT_OPEN);
  await expect(f.automation.close(target)).rejects.toThrow(NOT_OPEN);
  await expect(f.automation.navigate({ ...target, url: "https://ok.example/" })).rejects.toThrow(
    NOT_OPEN,
  );
  expect(guest.debugger.attach).not.toHaveBeenCalled();
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toEqual([]);
  // A page the window places for an agent is turned away from its very first request.
  const placed = fakeGuest("");
  placed.redirect = `${DOHC}/login`;
  f.views.ask.mockImplementationOnce(async () => {
    setTimeout(() => (f.add(placed, "placed"), void placed.loadURL("https://example.com/away")), 5);
    return "placed";
  });
  await expect(
    f.automation.open({
      workspaceId: "w",
      agentId: "a",
      canvasId: "canvas",
      url: "https://example.com/away",
    }),
  ).rejects.toThrow(UNAVAILABLE);
  expect(placed.url).toBe("");
});

it("acts through one shared DevTools session, as no one's input, until the person or a new page intervenes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture(10_000);
  const guest = page();
  const entry = f.add(guest);
  const snapshot = await f.automation.snapshot(target);
  expect(snapshot).toMatchObject({
    untrusted: true,
    truncated: false,
    nodes: [
      { ref: "g0s1:e1", role: "RootWebArea", name: "Shop" },
      { ref: "g0s1:e2", role: "button", name: "Buy" },
    ],
    diagnostics: { console: [], network: [] },
  });
  const expected: string[][] = [];
  const responses = snapshotResponses(() => guest);
  guest.debugger.sendCommand.mockImplementation(async (method, params = {}) => {
    if (method.startsWith("Input.")) expected.push([...entry.synthetic]);
    return responses[method]?.(params) ?? {};
  });
  entry.lastPress = Date.now();
  await f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" });
  expect(entry.lastPress).toBeUndefined();
  expect(f.inputs(guest).map(([, params]) => params)).toEqual([
    { type: "mouseMoved", x: 20, y: 15 },
    { type: "mousePressed", x: 20, y: 15, button: "left", clickCount: 1 },
    { type: "mouseReleased", x: 20, y: 15, button: "left", clickCount: 1 },
  ]);
  expect(expected).toEqual([["mouseMove"], ["mouseDown"], ["mouseUp"]]);
  expect(entry.control).toMatchObject({ controller: "agent", agentId: "agent" });
  expect(
    guest.debugger.sendCommand.mock.calls.some(([method]) => method === "Runtime.evaluate"),
  ).toBe(false);
  expect(guest.debugger.attach).toHaveBeenCalledOnce();
  await expect(
    f.automation.wait({ ...target, kind: "text", text: "Thanks" }),
  ).resolves.toMatchObject({ placementId: "card" });
  await expect(
    f.automation.act({ ...target, agentId: "other", kind: "click", ref: "g0s1:e2" }),
  ).rejects.toThrow("Another agent is using this page.");
  entry.control.noteHumanInput();
  await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
    "A person is using this page.",
  );
  // Reading goes on while the person holds the page; their input made the old refs stale.
  await f.automation.snapshot(target);
  vi.advanceTimersByTime(4_000);
  await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
    STALE,
  );
  await expect(
    f.automation.act({ ...target, kind: "click", ref: "g1s2:e2" }),
  ).resolves.toBeDefined();
  entry.control.bumpNavigation();
  await expect(f.automation.act({ ...target, kind: "click", ref: "g1s2:e2" })).rejects.toThrow(
    STALE,
  );
  expect(guest.debugger.attach).toHaveBeenCalledOnce();
  expect(guest.debugger.detach).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(guest.debugger.detach).toHaveBeenCalledOnce();
});

it.each([
  [".", 190],
  ["-", 189],
  ["'", 222],
  ["!", 49],
  ["(", 57],
  ["中", 0],
] as const)(
  "sends %s as text without triggering a navigation or editing key",
  (key, windowsVirtualKeyCode) => {
    const events = keyEvents(key)!;
    expect(events.down).toMatchObject({ key, windowsVirtualKeyCode, text: key });
    expect(events.up).toMatchObject({ key, windowsVirtualKeyCode });
  },
);

it.each(["click", "press"] as const)(
  "finishes a %s when its down event navigates",
  async (kind) => {
    const f = fixture();
    const guest = page();
    const entry = f.add(guest);
    await f.automation.snapshot(target);
    const responses = snapshotResponses(() => guest);
    guest.debugger.sendCommand.mockImplementation(async (method, params = {}) => {
      if (params.type === "keyDown" || params.type === "mousePressed")
        entry.control.bumpNavigation(true);
      return responses[method]?.(params) ?? {};
    });
    const action = kind === "press" ? { kind, key: "Enter" } : { kind };
    await f.automation.act({ ...target, ref: "g0s1:e2", ...action });
    expect(f.inputs(guest).at(-1)?.[1]).toMatchObject({
      type: kind === "press" ? "keyUp" : "mouseReleased",
    });
    await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
      STALE,
    );
  },
);

it("types and presses only once the page has the keyboard, and refuses a page the person can't see", async () => {
  const f = fixture();
  const guest = page();
  const entry = f.add(guest);
  await f.automation.snapshot(target);
  guest.focused = false;
  await expect(
    f.automation.act({ ...target, kind: "type", ref: "g0s1:e2", text: "hi" }),
  ).rejects.toThrow("dohc could not put the keyboard on this page. Bring its window forward.");
  expect(f.views.ask).toHaveBeenLastCalledWith(
    f.owner,
    expect.objectContaining({ kind: "host-focus", viewId: "view-card", focus: true }),
    expect.any(AbortSignal),
  );
  guest.focused = true;
  const hidden = "Switch to this canvas before automating its browser.";
  f.views.ask.mockRejectedValueOnce(Error(hidden));
  await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
    hidden,
  );
  f.views.ask.mockRejectedValueOnce(Error(hidden));
  await expect(f.automation.navigate({ ...target, url: "https://example.com/x" })).rejects.toThrow(
    hidden,
  );
  expect(guest.loadURL).not.toHaveBeenCalled();
  expect(f.inputs(guest)).toEqual([]);
  // A sign-in the site asks for is the person's alone.
  entry.auth = { challengeId: "c", host: "example.com", realm: "", answer() {} };
  const waiting = "This page is waiting for the person to sign in.";
  await expect(
    f.automation.act({ ...target, kind: "press", key: "Enter", ref: "g0s1:e2" }),
  ).rejects.toThrow(waiting);
  entry.auth = undefined;
  await f.automation.act({ ...target, kind: "press", key: "Enter", ref: "g0s1:e2" });
  await f.automation.act({ ...target, kind: "type", ref: "g0s1:e2", text: "" });
  await f.automation.act({ ...target, kind: "type", ref: "g0s1:e2", text: "hi", clear: false });
  expect(f.views.synthetic.mock.calls.map(([, event]) => event)).toEqual([
    "key:Enter",
    "key:Backspace",
    null,
  ]);
  expect(f.inputs(guest).map(([method, params]) => [method, params?.type ?? params])).toEqual([
    ["Input.dispatchKeyEvent", "keyDown"],
    ["Input.dispatchKeyEvent", "keyUp"],
    ["Input.dispatchKeyEvent", "rawKeyDown"],
    ["Input.dispatchKeyEvent", "keyUp"],
    ["Input.insertText", { text: "hi" }],
  ]);
  await expect(
    f.automation.act({ ...target, kind: "press", key: "toString", ref: "g0s1:e2" }),
  ).rejects.toThrow("dohc cannot press toString.");
  // The keyboard reaches the page a moment after the window focuses it.
  guest.focused = false;
  setTimeout(() => (guest.focused = true), 150);
  await f.automation.act({ ...target, kind: "press", key: "Tab", ref: "g0s1:e2" });
  expect(f.views.synthetic).toHaveBeenLastCalledWith(entry, "key:Tab", expect.any(Function));
});

it("reads and acts on no page with a frame on a dohc server, and forgets what it heard there", async () => {
  const f = fixture();
  const frames: object[] = [];
  const guest = page("https://example.com/", frames);
  f.add(guest);
  const first = await f.automation.snapshot(target);
  expect(first.nodes).toHaveLength(2);
  guest.debugger.emit("message", {}, "Runtime.consoleAPICalled", {
    type: "error",
    args: [{ value: "seen" }],
  });
  // A frame whose own address says nothing still runs as the dohc server that made it.
  frames.push({ frame: { id: "f", url: "about:blank", securityOrigin: DOHC } });
  await expect(f.automation.snapshot(target)).rejects.toThrow(UNAVAILABLE);
  expect(guest.debugger.detach).toHaveBeenCalledOnce();
  await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
    UNAVAILABLE,
  );
  // Nor is it shown or given the keyboard first.
  guest.focused = false;
  await expect(f.automation.act({ ...target, kind: "press", key: "Tab" })).rejects.toThrow(
    UNAVAILABLE,
  );
  expect(f.views.ask).not.toHaveBeenCalled();
  expect(f.inputs(guest)).toEqual([]);
  guest.focused = true;
  frames.length = 0;
  const after = await f.automation.snapshot(target);
  expect(after.diagnostics.console).toEqual([]);
});
