import type { ShareRecordStatus } from "./shareRecordStatus";
import * as Y from "yjs";
import { afterEach, expect, it, vi } from "vitest";
import { createNamedDesktopLiveCapture } from "./namedDesktopLive";
import {
  LiveAuthorityUnavailableError,
  type NamedLiveSelection,
} from "@dohc/ydoc-projection/named-live-browser-transport";
import type { ShareViewSelector } from "./shareViewInfo";

const transport = vi.hoisted(() => ({ factory: vi.fn() }));
vi.mock("@dohc/ydoc-projection/named-live-browser-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@dohc/ydoc-projection/named-live-browser-transport")>();
  return { ...actual, createNamedLiveBrowserTransport: transport.factory };
});
const socket = vi.hoisted(() => ({ opened: vi.fn() }));
vi.mock("ws", () => ({
  WebSocket: class {
    constructor(_url: string, _protocols: string[], options: { headers: Record<string, string> }) {
      socket.opened(options.headers);
    }
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function fixture(
  recordDelivery?: () => Promise<ShareRecordStatus | null>,
  isOnline = true,
  selector: ShareViewSelector = { access: "edit", versionId: null, paths: ["docs"] },
) {
  const doc = new Y.Doc();
  cleanup.push(async () => doc.destroy());
  let ended = false;
  let current = true,
    status = "disconnected",
    pendingUpdates = 0,
    reason: string | null = null;
  const listeners = new Set<(value: ReturnType<typeof state>) => void>();
  function state() {
    return { status, pendingUpdates, binding: null, reason };
  }
  function notify() {
    for (const listener of listeners) listener(state());
  }
  const closed = vi.fn();
  const removedListeners = new Set<(removed: { text: string }) => void>();
  const session = {
    doc,
    state,
    subscribe(fn: (value: ReturnType<typeof state>) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onRemovedText(fn: (removed: { text: string }) => void) {
      removedListeners.add(fn);
      return () => removedListeners.delete(fn);
    },
    async reconnect() {
      status = "live";
      notify();
    },
    disconnect() {
      status = "disconnected";
      notify();
    },
    edit(change: () => void) {
      pendingUpdates++;
      doc.transact(change);
      notify();
      return true;
    },
    close: closed,
  };
  const select = vi.fn(() => session);
  transport.factory.mockImplementation(() => ({ select, close: closed }));
  const frames = {
    receive: {
      maxFrameBytes: 1024,
      maxStateVectorBytes: 1024,
      maxUpdateBytes: 4096,
      maxSyncBytes: 4096,
    },
    maxQueuedBytes: 4096,
    maxQueuedFrames: 16,
    maxControlBytes: 4096,
    maxControlFrames: 8,
    maxAssemblyBytes: 4096,
  };
  const request = vi.fn<typeof fetch>(async (_url, options) => {
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer real-account-token");
    expect(new Headers(options?.headers).has("cookie")).toBe(false);
    expect(JSON.parse(String(options?.body))).toEqual({ shareId: "share", path: "docs/a.md" });
    return Response.json({
      kind: "named",
      userId: "reader",
      workspaceId: "named:grant",
      shareId: "share",
      grantId: "grant",
      path: "docs/a.md",
      objectId: "object",
      discriminator: "abcdefghijkl",
      expiresAtMs: Date.now() + 60000,
      ticket: { token: "a".repeat(64), expiresAtMs: Date.now() + 60000 },
      editorLimits: {
        provider: {
          frames,
          maxPendingUpdateBytes: 4096,
          maxPendingUpdates: 4,
          maxDeliveryAttempts: 2,
        },
        maxHttpResponseBytes: 4096,
        maxSocketBufferedBytes: 4096,
        connectTimeoutMs: 1000,
        sendTimeoutMs: 1000,
        drainPollMs: 10,
      },
    });
  });
  const preserveDraft = vi.fn(async () => {});
  const capture = createNamedDesktopLiveCapture({
    shareId: "share",
    selector,
    credentials: {
      relayUrl: "https://relay.test",
      token: "real-account-token",
      userId: "reader",
      signal: new AbortController().signal,
    },
    accessEnded: () => ended,
    assertCurrent() {
      if (!current) throw new Error("switched");
    },
    fetch: request,
    preserveDraft,
    recordDelivery,
    isOnline: () => isOnline,
  });
  return {
    refuse(code: string) {
      reason = code;
      status = "disconnected";
      notify();
    },
    select,
    stop(accessEnded: boolean) {
      ended = accessEnded;
      session.disconnect();
    },
    capture,
    request,
    closed,
    preserveDraft,
    session,
    switchWorkspace() {
      current = false;
    },
    quarantineEdit(change: () => void) {
      doc.transact(change);
      status = "quarantined";
      notify();
      return false;
    },
    removeText(text: string) {
      for (const listener of removedListeners) listener({ text });
    },
    retry() {
      status = "live";
      reason = "admission-unavailable";
      notify();
    },
    terminal() {
      status = "quarantined";
      reason = "authority-refused";
      notify();
    },
    ack() {
      pendingUpdates = 0;
      reason = null;
      notify();
    },
  };
}

it("tells the server a page is open only for a person's editor, never for a change made from main", async () => {
  const open = async (inEditor?: true) => {
    const provider = await fixture().capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
      ...(inEditor ? { inEditor } : {}),
    });
    transport.factory.mock.lastCall![0].openSocket("wss://relay.test/live", ["dohc-live-v1"]);
    await provider.close();
    return socket.opened.mock.lastCall![0] as Record<string, string>;
  };
  expect(await open(true)).toEqual({
    authorization: "Bearer real-account-token",
    "x-dohc-page-editor": "1",
  });
  expect(await open()).toEqual({ authorization: "Bearer real-account-token" });
});

it("reports only host acknowledgement as saved and never settles a local file", async () => {
  const f = fixture(),
    onSaveState = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
    onSaveState,
  });
  expect(transport.factory.mock.calls[0]![0].recordingContext()).toEqual({
    kind: "account",
    accountId: "reader",
  });
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "pending");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  expect(onSaveState).toHaveBeenLastCalledWith("settling", 1, "start");
  f.ack();
  expect(onSaveState).toHaveBeenLastCalledWith("saved-to-host", 1, "outcome");
  await provider.close();
  expect(f.preserveDraft).not.toHaveBeenCalled();
});

it("answers an agent's edit once the host holds it, and says so when live editing stops first", async () => {
  const f = fixture();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  await expect(provider.savedToHost!()).resolves.toBeUndefined();
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "pending");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  let held = false;
  const saved = provider.savedToHost!().then(() => {
    held = true;
  });
  await Promise.resolve();
  expect(held).toBe(false);
  f.ack();
  await saved;
  const next = new Y.Doc();
  next.getText("body").insert(0, "again");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(next));
  next.destroy();
  const stopped = provider.savedToHost!();
  f.terminal();
  await expect(stopped).rejects.toThrow("The live connection to the server closed.");
  await provider.close();
});

it("rejects a workspace switch and pinned-selector escape before editing", async () => {
  const f = fixture();
  await expect(
    f.capture.openYDocSession({
      path: "other/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toThrow("outside this view");
  expect(f.request).not.toHaveBeenCalled();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  f.switchWorkspace();
  expect(provider.liveWritable?.()).toBe(false);
  expect(() => provider.applyLocalUpdate(new Uint8Array([0, 0]))).toThrow("switched");
  expect(f.session.state().pendingUpdates).toBe(0);
  await provider.close();
});

it("co-edits any reached path in a joined workspace at Edit, and nothing outside the member's reach", async () => {
  const f = fixture(undefined, true, {
    access: "edit",
    versionId: null,
    paths: [],
    wholeWorkspace: true,
  });
  await expect(
    f.capture.openYDocSession({
      path: ".env/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toThrow("outside this view");
  expect(await f.capture.waitForAdmission!(".env/a.md", new AbortController().signal)).toBe(false);
  expect(f.request).not.toHaveBeenCalled();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  expect(f.request).toHaveBeenCalledOnce();
  await provider.close();
  const comment = fixture(undefined, true, {
    access: "comment",
    versionId: null,
    paths: [],
    wholeWorkspace: true,
  });
  await expect(
    comment.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toThrow("outside this view");
});

it("stops desktop admission retries when access ends", async () => {
  const f = fixture();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  const actual = await vi.importActual<
    typeof import("@dohc/ydoc-projection/named-live-browser-transport")
  >("@dohc/ydoc-projection/named-live-browser-transport");
  const options = transport.factory.mock.calls[0]![0] as Parameters<
    typeof actual.createNamedLiveBrowserTransport<NamedLiveSelection>
  >[0];
  const selected = {
    accountId: "reader",
    workspaceId: "named:grant",
    grantId: "grant",
    objectId: "object",
  };
  await options.authorize!(selected, new AbortController().signal);
  f.stop(true);
  await expect(options.authorize!(selected, new AbortController().signal)).rejects.toBeInstanceOf(
    LiveAuthorityUnavailableError,
  );
  vi.useFakeTimers();
  const openSocket = vi.fn();
  const manager = actual.createNamedLiveBrowserTransport({ ...options, openSocket });
  cleanup.push(async () => manager.close());
  const session = manager.select(selected);
  await session.reconnect();
  expect(session.state()).toMatchObject({
    status: "disconnected",
    reason: "authority-unavailable",
  });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.request).toHaveBeenCalledOnce();
  expect(openSocket).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await provider.close();
});

it.each(["owner-workspace", "named:other-grant"])(
  "refuses a desktop admission binding %s before opening a live transport",
  async (workspaceId) => {
    const f = fixture(),
      original = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (...args) => {
      const body = await (await original(...args)).json();
      return Response.json({ ...body, workspaceId });
    });
    await expect(
      f.capture.openYDocSession({
        path: "docs/a.md",
        contentKind: "richdoc",
        onRemoteUpdate: vi.fn(),
      }),
    ).rejects.toThrow();
    expect(transport.factory).not.toHaveBeenCalled();
  },
);
