import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({}));
import { collectBlockedDohcOrigins } from "../security/dohcOrigins";
import { createBrowserAutomation } from "./browserAutomation";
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    devTools: false,
    focused: true,
    debugger: tools,
    isDestroyed: () => false,
    getURL: () => guest.url,
    getTitle: () => "Page",
    isLoading: () => guest.loading,
    isDevToolsOpened: () => guest.devTools,
    isFocused: () => guest.focused,
    stop: vi.fn(),
    // Loads at once unless a redirect the test names is refused first. A jump within the page commits at once and
    // starts no load, so its promise need never settle. A load that commits nothing, as a 204 does, only starts, and
    // one Chrome turns down fails before it starts.
    redirect: undefined as string | undefined,
    commits: true,
    starts: true,
    loadURL: vi.fn(async (next: string) => {
      const [here, hash] = [guest.url.split("#")[0], next.split("#")];
      if (hash.length > 1 && hash[0] === here) {
        guest.url = next;
        guest.emit("did-navigate-in-page", {}, next, true);
        return new Promise<void>(() => {});
      }
      if (!guest.starts) throw Error("ERR_FAILED (-2) loading");
      guest.emit("did-start-navigation", { url: next, isMainFrame: true, isSameDocument: false });
      if (!guest.commits) throw Error("ERR_ABORTED (-3) loading");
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

it("opens a page that asks the person to sign in, and shows it until they answer", async () => {
  const f = fixture();
  const fresh = fakeGuest("");
  f.views.ask.mockImplementationOnce(async () => {
    setTimeout(() => {
      const entry = f.add(fresh, "placed");
      entry.lastRequestedUrl = "https://intranet.example/";
      fresh.loading = true;
      setTimeout(() => {
        entry.auth = { challengeId: "c", host: "intranet.example", realm: "Staff", answer() {} };
      }, 5);
    }, 5);
    return "placed";
  });
  const open = { workspaceId: "w", agentId: "agent", canvasId: "canvas" };
  await expect(
    f.automation.open({ ...open, url: "https://intranet.example/" }),
  ).resolves.toMatchObject({
    placementId: "placed",
    url: "https://intranet.example/",
    authPromptPending: true,
  });
  const pending = { ...target, placementId: "placed" };
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toMatchObject([
    { placementId: "placed", authPromptPending: true },
  ]);
  await expect(f.automation.wait({ ...pending, kind: "load", timeoutMs: 20 })).rejects.toThrow(
    /timeout/iu,
  );
  // Only the person answers. Until then the agent can read the page's state but not change it.
  const waiting = "This page is waiting for the person to sign in.";
  await expect(
    f.automation.navigate({ ...pending, url: "https://intranet.example/x" }),
  ).rejects.toThrow(waiting);
  await expect(f.automation.snapshot(pending)).rejects.toThrow(NOT_OPEN);
  expect(fresh.loadURL).not.toHaveBeenCalled();
  // Once they answer, the page is still there while it loads.
  f.views.entries().find((view) => view.placementId === "placed")!.auth = undefined;
  await expect(f.automation.wait({ ...pending, kind: "load", timeoutMs: 20 })).rejects.toThrow(
    /timeout/iu,
  );
  // A failed load stays visible, unless it was on its way to a dohc server.
  const failed = f.add(fakeGuest("chrome-error://chromewebdata/"), "failed");
  failed.failed = { code: -105, description: "ERR_NAME_NOT_RESOLVED" };
  failed.lastRequestedUrl = "https://nope.example/";
  const hidden = f.add(fakeGuest("chrome-error://chromewebdata/"), "hidden");
  hidden.failed = { code: -102, description: "ERR_CONNECTION_REFUSED" };
  hidden.lastRequestedUrl = `${DOHC}/files`;
  expect(
    f.automation.status({ workspaceId: "w", agentId: "agent" }).map((view) => view.url),
  ).toEqual(["https://intranet.example/", "https://nope.example/"]);
  await expect(f.automation.close(pending)).resolves.toEqual({
    placementId: "placed",
    closed: true,
  });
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

it("finishes a jump within the page and a load that commits nothing at once", async () => {
  const f = fixture();
  const guest = page("https://example.com/shop");
  const entry = f.add(guest);
  const started = Date.now();
  await expect(
    f.automation.navigate({ ...target, url: "https://example.com/shop#reviews" }),
  ).resolves.toMatchObject({ url: "https://example.com/shop#reviews" });
  guest.commits = false;
  await expect(
    f.automation.navigate({ ...target, url: "https://example.com/empty" }),
  ).resolves.toMatchObject({ url: "https://example.com/shop#reviews" });
  guest.starts = false;
  await expect(
    f.automation.navigate({ ...target, url: "https://example.com/never" }),
  ).resolves.toMatchObject({ url: "https://example.com/shop#reviews" });
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(entry.control.controller).toBe("agent");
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
  expect(entry.synthetic).toEqual([]);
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

it("reads while the person types, and never gives an old ref to another element", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture();
  const guest = page();
  const entry = f.add(guest);
  const responses = snapshotResponses(() => guest);
  let during = () => {};
  guest.debugger.sendCommand.mockImplementation(async (method, params = {}) => {
    if (method === "Accessibility.getFullAXTree") during();
    return responses[method]?.(params) ?? {};
  });
  during = () => entry.control.noteHumanInput();
  const typing = await f.automation.snapshot(target);
  expect(typing.nodes[1]).toMatchObject({ ref: "g0s1:e2", name: "Buy" });
  vi.advanceTimersByTime(4_000);
  await expect(f.automation.act({ ...target, kind: "click", ref: "g0s1:e2" })).rejects.toThrow(
    STALE,
  );
  during = () => entry.control.bumpNavigation();
  await expect(f.automation.snapshot(target)).rejects.toThrow("The page changed");
  during = () => {};
  const first = await f.automation.snapshot(target);
  const second = await f.automation.snapshot(target);
  expect(first.nodes.map((node) => node.ref)).toEqual(["g2s3:e1", "g2s3:e2"]);
  expect(second.nodes.map((node) => node.ref)).toEqual(["g2s4:e1", "g2s4:e2"]);
  await expect(f.automation.act({ ...target, kind: "click", ref: "g2s3:e2" })).rejects.toThrow(
    STALE,
  );
  expect(f.inputs(guest)).toEqual([]);
});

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

it("chooses only an option a person could, and says why not", async () => {
  const f = fixture();
  const guest = page();
  f.add(guest);
  const responses = snapshotResponses(() => guest);
  let answer = "";
  guest.debugger.sendCommand.mockImplementation(async (method, params = {}) =>
    method === "Runtime.callFunctionOn"
      ? { result: { value: answer } }
      : (responses[method]?.(params) ?? {}),
  );
  await f.automation.snapshot(target);
  const select = { ...target, kind: "select" as const, ref: "g0s1:e2", values: ["Large"] };
  answer = "That option is disabled.";
  await expect(f.automation.act(select)).rejects.toThrow(answer);
  answer = "";
  await expect(f.automation.act(select)).resolves.toMatchObject({ placementId: "card" });
  expect(guest.debugger.sendCommand).toHaveBeenCalledWith(
    "Runtime.callFunctionOn",
    expect.objectContaining({ arguments: [{ value: ["Large"] }], objectId: "doc" }),
  );
  expect(guest.debugger.sendCommand).toHaveBeenCalledWith("Runtime.releaseObject", {
    objectId: "doc",
  });
});

it("stops an action that ran out of time before it touches the page", async () => {
  const f = fixture();
  const guest = page();
  f.add(guest);
  const responses = snapshotResponses(() => guest);
  guest.debugger.sendCommand.mockImplementation(async (method, params = {}) => {
    if (method === "DOM.getBoxModel") await sleep(60);
    return responses[method]?.(params) ?? {};
  });
  await f.automation.snapshot(target);
  await expect(
    f.automation.act({ ...target, kind: "click", ref: "g0s1:e2", timeoutMs: 20 }),
  ).rejects.toThrow(/timed out|timeout/iu);
  await sleep(100);
  expect(f.inputs(guest)).toEqual([]);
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

it("stops waiting once DevTools takes the page, and pauses the page when an agent closes it", async () => {
  const f = fixture();
  const guest = page();
  const entry = f.add(guest);
  const never = f.automation.wait({ ...target, kind: "text", text: "Never" });
  await sleep(10);
  guest.debugger.attached = false;
  guest.debugger.emit("detach", {}, "canceled_by_user");
  await expect(never).rejects.toThrow("The page changed");
  guest.devTools = true;
  await expect(f.automation.snapshot(target)).rejects.toThrow(
    "Close DevTools on this page before automating it.",
  );
  guest.devTools = false;
  await f.automation.snapshot(target);
  await expect(f.automation.close(target)).resolves.toEqual({ placementId: "card", closed: true });
  expect(f.views.send).toHaveBeenCalledWith(f.owner, {
    kind: "host-close",
    workspaceId: "w",
    canvasId: "canvas",
    placementId: "card",
  });
  expect(f.views.close).toHaveBeenCalledWith(entry);
  expect(guest.debugger.detach).toHaveBeenCalledOnce();
  await expect(f.automation.wait({ ...target, kind: "load" })).rejects.toThrow(NOT_OPEN);
});

it("keeps waiting for text through a page between documents, and stops once the page closes", async () => {
  const f = fixture();
  const guest: FakeGuest = fakeGuest("https://example.com/");
  const entry = f.add(guest);
  const responses = snapshotResponses(() => guest);
  let stale = 2;
  guest.debugger.sendCommand.mockImplementation(async (method, params = {}) => {
    if (method === "DOM.resolveNode" && stale-- > 0) throw Error("No node with given id found");
    return responses[method]?.(params) ?? {};
  });
  await expect(
    f.automation.wait({ ...target, kind: "text", text: "Thanks" }),
  ).resolves.toMatchObject({ placementId: "card" });
  expect(stale).toBe(-1);
  const never = f.automation.wait({ ...target, kind: "text", text: "Never" });
  await sleep(10);
  f.views.close(entry);
  await expect(never).rejects.toThrow(NOT_OPEN);
});

it("stops and cleans up a timed-out open, shares one deadline, and keeps human takeovers alive", async () => {
  const f = fixture();
  const open = { workspaceId: "w", agentId: "agent", canvasId: "canvas" };
  // Slow host-open + slow initial load share a single deadline; timeout stops and closes the uncommitted page.
  const slow = fakeGuest("");
  let slowEntry: BrowserViewEntry | undefined;
  f.views.ask.mockImplementationOnce(async () => {
    await sleep(40);
    slowEntry = f.add(slow, "slow-card");
    slow.loading = true;
    return "slow-card";
  });
  const started = Date.now();
  await expect(
    f.automation.open({ ...open, url: "https://slow.example/", timeoutMs: 70 }),
  ).rejects.toThrow(/timeout/iu);
  expect(Date.now() - started).toBeLessThan(200);
  expect(slow.stop).toHaveBeenCalledOnce();
  expect(f.views.close).toHaveBeenCalledWith(slowEntry);
  expect(f.views.send).toHaveBeenCalledWith(f.owner, {
    kind: "host-close",
    workspaceId: "w",
    canvasId: "canvas",
    placementId: "slow-card",
  });
  // Aborting before the guest attaches closes the pending placement so no unguarded load can run afterward.
  f.views.ask.mockResolvedValueOnce("early-card");
  await expect(
    f.automation.open({ ...open, url: "https://early.example/", timeoutMs: 20 }),
  ).rejects.toThrow(/timeout/iu);
  expect(f.views.send).toHaveBeenCalledWith(f.owner, {
    kind: "host-close",
    workspaceId: "w",
    canvasId: "canvas",
    placementId: "early-card",
  });
  // A person stepping in during open keeps their load running untouched.
  const taken = fakeGuest("");
  f.views.ask.mockImplementationOnce(async () => {
    setTimeout(() => {
      const entry = f.add(taken, "taken-card");
      taken.loading = true;
      setTimeout(() => entry.control.noteHumanInput(), 5);
    }, 5);
    return "taken-card";
  });
  await expect(
    f.automation.open({ ...open, url: "https://taken.example/", timeoutMs: 200 }),
  ).rejects.toThrow("A person is using this page.");
  expect(taken.stop).not.toHaveBeenCalled();
});

it("admits existing-page open before switching canvases, validates refs before focusing, and rechecks visibility mid-action", async () => {
  const f = fixture();
  const guest = page();
  const entry = f.add(guest);
  await f.automation.snapshot(target);
  // Stale ref rejects before asking the window to focus the webview.
  await expect(
    f.automation.act({ ...target, kind: "type", ref: "g0s99:e2", text: "nope" }),
  ).rejects.toThrow(STALE);
  expect(f.views.ask).not.toHaveBeenCalled();
  // Navigation during async focus invalidates the ref before touching the page.
  f.views.ask.mockImplementationOnce(async () => {
    entry.control.bumpNavigation();
    return "card";
  });
  await expect(
    f.automation.act({ ...target, kind: "type", ref: "g0s1:e2", text: "nope" }),
  ).rejects.toThrow(STALE);
  expect(f.inputs(guest)).toEqual([]);
  // Take control as agent-1, then another agent's open() rejects without calling host-open.
  const fresh = await f.automation.snapshot(target);
  const buyRef = fresh.nodes[1]!.ref!;
  await f.automation.act({ ...target, kind: "hover", ref: buyRef });
  f.views.ask.mockClear();
  await expect(
    f.automation.open({
      workspaceId: "w",
      agentId: "agent-2",
      canvasId: "canvas",
      placementId: "card",
      url: "https://example.com/refused",
    }),
  ).rejects.toThrow("Another agent is using this page.");
  expect(f.views.ask).not.toHaveBeenCalled();
  // Switching canvases between mouseMoved and mousePressed aborts the click before pressing.
  guest.debugger.sendCommand.mockClear();
  const hidden = "Switch to this canvas before automating its browser.";
  let asks = 0;
  f.views.ask.mockImplementation(async () => {
    if (++asks >= 3) throw Error(hidden);
    return "card";
  });
  await expect(f.automation.act({ ...target, kind: "click", ref: buyRef })).rejects.toThrow(hidden);
  expect(f.inputs(guest).map(([, params]) => params?.type)).toEqual(["mouseMoved"]);
  // Navigation during a later visibility acknowledgement invalidates the ref before mousePressed.
  guest.debugger.sendCommand.mockClear();
  let navAsks = 0;
  f.views.ask.mockImplementation(async () => {
    if (++navAsks === 2) entry.control.bumpNavigation();
    return "card";
  });
  await expect(f.automation.act({ ...target, kind: "click", ref: buyRef })).rejects.toThrow(STALE);
  expect(f.inputs(guest)).toEqual([]);
  const navFresh = await f.automation.snapshot(target);
  const navBuyRef = navFresh.nodes[1]!.ref!;
  // Switching canvases between keyDown and keyUp aborts before dispatching keyUp.
  guest.debugger.sendCommand.mockClear();
  let keyAsks = 0;
  f.views.ask.mockImplementation(async () => {
    if (++keyAsks >= 3) throw Error(hidden);
    return "card";
  });
  await expect(
    f.automation.act({ ...target, kind: "press", key: "Enter", ref: navBuyRef }),
  ).rejects.toThrow(hidden);
  expect(f.inputs(guest).map(([, params]) => params?.type)).toEqual(["keyDown"]);
  // Losing page availability during focus wait fails as closed rather than reporting focused.
  f.views.ask.mockResolvedValue("card");
  guest.focused = false;
  setTimeout(() => (guest.url = `${DOHC}/files`), 10);
  await expect(
    f.automation.act({ ...target, kind: "press", key: "Enter", ref: navBuyRef }),
  ).rejects.toThrow(NOT_OPEN);
  // A refused redirect does not permanently hide a later unrelated failed load on the same card.
  const card2 = fakeGuest("https://example.com/");
  const entry2 = f.add(card2, "card-2");
  card2.redirect = `${DOHC}/login`;
  await expect(
    f.automation.navigate({ ...target, placementId: "card-2", url: "https://example.com/away" }),
  ).rejects.toThrow(UNAVAILABLE);
  card2.redirect = undefined;
  card2.emit("did-start-navigation", {
    url: "https://broken.example/",
    isMainFrame: true,
    isSameDocument: false,
  });
  card2.url = "chrome-error://chromewebdata/";
  entry2.lastRequestedUrl = "https://broken.example/";
  entry2.failed = { code: -105, description: "ERR_NAME_NOT_RESOLVED" };
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toContainEqual(
    expect.objectContaining({ placementId: "card-2", url: "https://broken.example/" }),
  );
});

it("keeps a paused page alive and guarded across concurrent opens, and rejects explicit profile on reopen", async () => {
  const f = fixture();
  const open = { workspaceId: "w", agentId: "agent", canvasId: "canvas", placementId: "paused" };
  await expect(
    f.automation.open({ ...open, url: "https://shop.example/", profile: "incognito" }),
  ).rejects.toThrow(/Omit profile when reopening/u);
  // Two concurrent opens on one paused card: when the shorter one times out, the longer one survives and finishes.
  const first = f.automation.open({ ...open, url: "https://shop.example/", timeoutMs: 25 });
  const second = f.automation.open({ ...open, url: "https://shop.example/", timeoutMs: 500 });
  const guest = fakeGuest("");
  guest.loading = true;
  f.add(guest, "paused");
  await expect(first).rejects.toThrow(/timeout/iu);
  expect(guest.stop).not.toHaveBeenCalled();
  expect(f.views.close).not.toHaveBeenCalled();
  expect(f.views.send).not.toHaveBeenCalledWith(
    f.owner,
    expect.objectContaining({ kind: "host-close", placementId: "paused" }),
  );
  guest.url = "https://shop.example/";
  guest.loading = false;
  await expect(second).resolves.toMatchObject({
    placementId: "paused",
    url: "https://shop.example/",
  });
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toContainEqual(
    expect.objectContaining({ placementId: "paused", url: "https://shop.example/" }),
  );
  // While a second concurrent open is still loading, a dohc-server redirect remains blocked after the first times out.
  const guardOpen = {
    workspaceId: "w",
    agentId: "agent",
    canvasId: "canvas",
    placementId: "paused-2",
  };
  const third = f.automation.open({ ...guardOpen, url: "https://shop.example/", timeoutMs: 25 });
  const fourth = f.automation.open({ ...guardOpen, url: "https://shop.example/", timeoutMs: 500 });
  await expect(third).rejects.toThrow(/timeout/iu);
  const guarded = fakeGuest("");
  const prevented = vi.fn();
  f.add(guarded, "paused-2");
  guarded.emit("will-redirect", {
    url: `${DOHC}/files`,
    isMainFrame: true,
    preventDefault: prevented,
  });
  expect(prevented).toHaveBeenCalled();
  await expect(fourth).rejects.toThrow(UNAVAILABLE);
  // Staggered reopen: a second open arriving after the guest attaches still shares the opening count.
  const staggered = {
    workspaceId: "w",
    agentId: "agent",
    canvasId: "canvas",
    placementId: "staggered",
  };
  const slowAbort = new AbortController();
  const slow = f.automation.open({
    ...staggered,
    url: "https://shop.example/slow",
    signal: slowAbort.signal,
  });
  const staggeredGuest = fakeGuest("");
  staggeredGuest.loading = true;
  const staggeredEntry = f.add(staggeredGuest, "staggered");
  staggeredEntry.lastRequestedUrl = "https://shop.example/slow";
  // Wait until the first open holds the attached loading guest before starting the staggered open.
  await vi.waitFor(() => expect(staggeredEntry.control.controller).toBe("agent"), { interval: 5 });
  const followUp = f.automation.open({
    ...staggered,
    url: "https://shop.example/ready",
    timeoutMs: 500,
  });
  slowAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  await expect(slow).rejects.toThrow(/timeout/iu);
  expect(staggeredGuest.stop).not.toHaveBeenCalled();
  expect(f.views.close).not.toHaveBeenCalled();
  expect(f.views.send).not.toHaveBeenCalledWith(
    f.owner,
    expect.objectContaining({ kind: "host-close", placementId: "staggered" }),
  );
  await expect(followUp).resolves.toMatchObject({
    placementId: "staggered",
    url: "https://shop.example/ready",
  });
  expect(f.automation.status({ workspaceId: "w", agentId: "agent" })).toContainEqual(
    expect.objectContaining({ placementId: "staggered", url: "https://shop.example/ready" }),
  );
  // If every overlapping staggered open aborts before the page commits, the last one cleans it up.
  const both = {
    workspaceId: "w",
    agentId: "agent",
    canvasId: "canvas",
    placementId: "staggered-abort",
  };
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const firstStaggered = f.automation.open({
    ...both,
    url: "https://shop.example/hang-1",
    signal: firstAbort.signal,
  });
  const hangGuest = fakeGuest("");
  hangGuest.loading = true;
  hangGuest.loadURL = vi.fn(() => new Promise<void>(() => {}));
  const hangEntry = f.add(hangGuest, "staggered-abort");
  hangEntry.lastRequestedUrl = "https://shop.example/hang-1";
  await vi.waitFor(() => expect(hangEntry.control.controller).toBe("agent"), { interval: 5 });
  const secondStaggered = f.automation.open({
    ...both,
    url: "https://shop.example/hang-2",
    signal: secondAbort.signal,
  });
  firstAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  await expect(firstStaggered).rejects.toThrow(/timeout/iu);
  expect(hangGuest.stop).not.toHaveBeenCalled();
  expect(f.views.close).not.toHaveBeenCalled();
  secondAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  await expect(secondStaggered).rejects.toThrow(/timeout/iu);
  expect(hangGuest.stop).toHaveBeenCalled();
  expect(f.views.send).toHaveBeenCalledWith(
    f.owner,
    expect.objectContaining({ kind: "host-close", placementId: "staggered-abort" }),
  );
  expect(f.views.close).toHaveBeenCalledWith(hangEntry);
});
