import { LIVE_CONNECTION_LIMIT_MESSAGES } from "@dohc/live-session-contract/live-connection";
import type { ShareRecordStatus } from "./shareRecordStatus";
import * as Y from "yjs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNamedDesktopLiveCapture, waitForNamedDesktopAdmission } from "./namedDesktopLive";
import { SharedDocumentWaitingError } from "../ipc/sharedDocumentOpenState";
import {
  LiveAuthorityUnavailableError,
  type NamedLiveSelection,
} from "@dohc/ydoc-projection/named-live-browser-transport";
import { preserveLiveDraft } from "./liveDraftRecovery";
import type { ShareViewSelector } from "./shareViewInfo";

const transport = vi.hoisted(() => ({ factory: vi.fn() }));
vi.mock("@dohc/ydoc-projection/named-live-browser-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@dohc/ydoc-projection/named-live-browser-transport")>();
  return { ...actual, createNamedLiveBrowserTransport: transport.factory };
});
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

it.each(["pending", "refused"] as const)(
  "does not open body or field editing for a %s record draft",
  async (state) => {
    const f = fixture(async () => ({ state, contentHash: null, canDiscard: false }));
    await expect(
      f.capture.openYDocSession({
        path: "docs/a.md",
        contentKind: "richdoc",
        onRemoteUpdate: vi.fn(),
      }),
    ).rejects.toThrow(state === "pending" ? "Waiting to send" : "did not accept");
    expect(f.request).not.toHaveBeenCalled();
    expect(transport.factory).not.toHaveBeenCalled();
  },
);

it("reports a failed connection without blaming the owner after acceptance", async () => {
  const f = fixture(async () => ({ state: "accepted", contentHash: null, canDiscard: false }));
  f.request.mockRejectedValue(new TypeError("offline"));
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toMatchObject({
    waiting: {
      state: "failed",
      message: "dohc could not connect. Check your connection.",
      reason: "dohc could not connect to the server. Check your connection.",
    },
  });
  expect(transport.factory).not.toHaveBeenCalled();
});

it("shows known offline state even while a creation is still pending", async () => {
  const f = fixture(
    async () => ({ state: "pending", contentHash: null, canDiscard: false }),
    false,
  );
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toMatchObject({
    waiting: { state: "offline", message: "This device is offline. Connect to edit this file." },
  });
  expect(f.request).not.toHaveBeenCalled();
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

it("reports no file head with the note and each update, so the note check still judges a shared note", async () => {
  const f = fixture();
  const onRemoteUpdate = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate,
  });
  expect(provider.headSha256).toBeNull();
  f.session.doc.getMap("meta").set("dohcMarkdownSourceSha256", "c".repeat(64));
  expect(
    onRemoteUpdate,
    "forward the update without a head -> the renderer forgets the head and checks the note for good",
  ).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), { sha256: null });
  await provider.close();
});

it("preserves exact pending state before close and retains the provider if storage fails", async () => {
  const f = fixture();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "unsent work");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  const exact = Y.encodeStateAsUpdate(provider.doc);
  f.preserveDraft.mockRejectedValueOnce(new Error("disk full"));
  await expect(provider.close()).rejects.toThrow("disk full");
  expect(f.closed).not.toHaveBeenCalled();
  expect(Y.encodeStateAsUpdate(provider.doc)).toEqual(exact);
  await provider.close();
  expect(f.preserveDraft).toHaveBeenLastCalledWith({
    path: "docs/a.md",
    objectId: "object",
    remoteWorkspaceId: "named:grant",
    update: exact,
  });
  expect(f.closed).toHaveBeenCalledOnce();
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

it("retains an edit quarantined before queue admission across failed recovery and retry", async () => {
  const f = fixture();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  f.session.edit = f.quarantineEdit;
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "larger than the pending budget");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  expect(f.session.state().pendingUpdates).toBe(0);
  const exact = Y.encodeStateAsUpdate(provider.doc);
  f.preserveDraft.mockRejectedValueOnce(new Error("disk full"));
  await expect(provider.close()).rejects.toThrow("disk full");
  expect(f.closed).not.toHaveBeenCalled();
  expect(Y.encodeStateAsUpdate(provider.doc)).toEqual(exact);
  await provider.close();
  expect(f.preserveDraft).toHaveBeenLastCalledWith({
    path: "docs/a.md",
    objectId: "object",
    remoteWorkspaceId: "named:grant",
    update: exact,
  });
  expect(f.closed).toHaveBeenCalledOnce();
});

it("writes exact recovery under its original local workspace without admitting secret paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-named-recovery-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const draft = {
    path: "docs/a.md",
    objectId: "object",
    remoteWorkspaceId: "owner-workspace",
    update: new Uint8Array([0, 0]),
  };
  await preserveLiveDraft(directory, "recipient-workspace", draft);
  const names = await readdir(directory);
  expect(names).toHaveLength(1);
  const row = JSON.parse(await readFile(join(directory, names[0]!), "utf8"));
  expect(row.workspaceId).toBe("recipient-workspace");
  expect(Buffer.from(row.updateBase64, "base64")).toEqual(Buffer.from(draft.update));
  await expect(
    preserveLiveDraft(directory, "other-workspace", { ...draft, path: ".env" }),
  ).rejects.toThrow("cannot enter draft recovery");
  expect(await readdir(directory)).toEqual(names);
});

it.each([false, true])("records whether non-live status means ended access: %s", async (ended) => {
  const f = fixture(),
    onSaveState = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
    onSaveState,
  });
  f.stop(ended);
  expect(onSaveState).toHaveBeenLastCalledWith(
    "read-only",
    0,
    "status",
    undefined,
    ended ? "access-ended" : "reconnecting",
  );
  await provider.close();
});

it.each([
  ["transport-closed", "reconnecting"],
  ["paused", "live-stopped"],
  ["live-stopped", "live-stopped"],
  ["access-removed", "access-ended"],
] as const)("says why a page stopped being live when its reason is %s", async (reason, cause) => {
  const f = fixture(),
    onSaveState = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
    onSaveState,
  });
  f.refuse(reason);
  expect(onSaveState).toHaveBeenLastCalledWith("read-only", 0, "status", undefined, cause);
  await provider.close();
});

it("opens the winner of a record name race once creation status clears", async () => {
  let delivery: ShareRecordStatus | null = {
    state: "refused",
    contentHash: null,
    canDiscard: false,
  };
  const f = fixture(async () => delivery);
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toThrow("did not accept");
  expect(f.request).not.toHaveBeenCalled();
  delivery = null;
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  expect(f.request).toHaveBeenCalledOnce();
  expect(provider.liveWritable?.()).toBe(true);
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "Continue the winner's record");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  expect(provider.doc.getText("body").toString()).toBe("Continue the winner's record");
  f.ack();
  await provider.close();
  expect(f.preserveDraft).not.toHaveBeenCalled();
});

it("keeps a readiness stream until the host wakes it and closes it after readiness", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(new TextEncoder().encode("waiting\n"));
          },
          cancel,
        }),
        { headers: { "content-type": "text/plain" } },
      ),
  );
  const waiting = waitForNamedDesktopAdmission({
    relayUrl: "https://relay.test",
    token: "token",
    shareId: "share",
    path: "docs/a.md",
    signal: new AbortController().signal,
    fetch,
  });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  stream.enqueue(new TextEncoder().encode("ready\n"));
  expect(await waiting).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetch.mock.calls).toHaveLength(1);
});

it("checks readiness only inside the pinned share and discards an answer after switching", async () => {
  const f = fixture();
  expect(await f.capture.waitForAdmission!("other/a.md", new AbortController().signal)).toBe(false);
  expect(f.request).not.toHaveBeenCalled();
  f.request.mockImplementationOnce(async () => {
    f.switchWorkspace();
    return new Response("waiting\nready\n", { headers: { "content-type": "text/plain" } });
  });
  await expect(
    f.capture.waitForAdmission!("docs/a.md", new AbortController().signal),
  ).rejects.toThrow("switched");
  expect(f.request).toHaveBeenCalledOnce();
});

it("returns unavailable when the relay ends a readiness wait", async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce(
    new Response("waiting\nunavailable\n", { headers: { "content-type": "text/plain" } }),
  );
  expect(await f.capture.waitForAdmission!("docs/a.md", new AbortController().signal)).toBe(false);
  expect(transport.factory).not.toHaveBeenCalled();
});

// The relay's host answered at once that it will not host the document, as
// when it is full. The open ends with that answer, in words, instead of the
// waiting state that waits for the host again.
it.each([
  ["live_host_full", "The server is editing too many pages right now."],
  ["live_paused_by_owner", "The owner paused live editing for this page."],
  ["document-unavailable", "The page moved or was deleted."],
])("ends the open with the host's %s refusal and says why", async (code, reason) => {
  const f = fixture();
  f.request.mockResolvedValueOnce(Response.json({ ok: false, code }, { status: 409 }));
  const opened = f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  await expect(opened).rejects.toBeInstanceOf(SharedDocumentWaitingError);
  await expect(opened).rejects.toMatchObject({
    waiting: {
      state: "host-refused",
      message: `dohc could not open this page for editing. ${reason}`,
      reason,
    },
  });
  expect(transport.factory).not.toHaveBeenCalled();
});

// A page its owner never opened in dohc has no live-editing history yet. The
// owner's desktop starts one by itself, so the open waits for the host to be
// ready instead of for Try again.
it("waits for the owner's desktop when the host says the page has no live history yet", async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce(
    Response.json({ ok: false, code: "live-document-without-lineage" }, { status: 409 }),
  );
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toMatchObject({
    waiting: {
      state: "host-refused",
      reason: "Editing starts once the owner's dohc is online.",
      awaitsHost: true,
    },
  });
});

it("does not guess why when the host gives a refusal dohc does not know", async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce(
    Response.json({ ok: false, code: "something-new" }, { status: 409 }),
  );
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toMatchObject({
    waiting: { state: "host-refused", message: "dohc could not open this page for editing." },
  });
});

it.each([
  ["answers 404", () => Promise.resolve(Response.json({ ok: false }, { status: 404 }))],
  [
    "holds the open past its deadline",
    () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
  ],
])("says the relay is not ready for the file when it %s", async (_case, answer) => {
  const f = fixture();
  f.request.mockImplementationOnce(answer);
  await expect(
    f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    }),
  ).rejects.toMatchObject({
    waiting: {
      state: "failed",
      message: "dohc could not open this file for editing.",
      reason: "The server did not start live editing for this page.",
      relayNotReady: true,
    },
  });
});

it.each([
  ["the relay answers 503", () => Promise.resolve(new Response(null, { status: 503 }))],
  ["the connection fails", () => Promise.reject(new TypeError("offline"))],
])("does not say the relay is not ready for the file when %s", async (_case, answer) => {
  const f = fixture();
  f.request.mockImplementationOnce(answer);
  const error = await f.capture
    .openYDocSession({ path: "docs/a.md", contentKind: "richdoc", onRemoteUpdate: vi.fn() })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ waiting: { state: "failed" } });
  expect((error as SharedDocumentWaitingError).waiting.relayNotReady).toBeUndefined();
});

it.each(Object.entries(LIVE_CONNECTION_LIMIT_MESSAGES))(
  "shows the %s opening refusal",
  async (code, message) => {
    const f = fixture();
    f.session.reconnect = async () => {};
    const state = f.session.state;
    f.session.state = () => ({ ...state(), reason: code });
    await expect(
      f.capture.openYDocSession({
        path: "docs/a.md",
        contentKind: "richdoc",
        onRemoteUpdate: vi.fn(),
      }),
    ).rejects.toMatchObject({ waiting: { state: "failed", message, reason: message } });
    expect(f.closed).toHaveBeenCalled();
  },
);

it.each(Object.entries(LIVE_CONNECTION_LIMIT_MESSAGES))(
  "reports the %s session refusal through the desktop notice hook",
  async (code, message) => {
    const f = fixture(),
      onEditRefused = vi.fn(),
      onSaveState = vi.fn();
    const provider = await f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
      onEditRefused,
      onSaveState,
    });
    f.refuse(code);
    expect(onEditRefused).toHaveBeenLastCalledWith(code, message);
    expect(onSaveState).toHaveBeenLastCalledWith(
      "read-only",
      0,
      "status",
      undefined,
      "reconnecting",
    );
    expect(provider.liveWritable!()).toBe(false);
    await provider.close();
  },
);

it("tells the desktop what someone else's change removed of its text, until the session closes", async () => {
  const f = fixture(),
    onTextRemoved = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
    onTextRemoved,
  });
  f.removeText("Mine");
  expect(onTextRemoved).toHaveBeenCalledExactlyOnceWith("Mine");

  await provider.close();
  f.removeText("After");
  expect(onTextRemoved).toHaveBeenCalledOnce();
});

it("keeps editing on retryable admission and stops on a terminal refusal", async () => {
  const f = fixture(),
    onSaveState = vi.fn();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
    onSaveState,
  });
  const edit = new Y.Doc();
  edit.getText("body").insert(0, "pending");
  provider.applyLocalUpdate(Y.encodeStateAsUpdate(edit));
  edit.destroy();
  f.retry();
  expect(provider.liveWritable?.()).toBe(true);
  expect(onSaveState.mock.calls.some(([state]) => state === "read-only")).toBe(false);
  f.ack();
  expect(onSaveState).toHaveBeenLastCalledWith("saved-to-host", 1, "outcome");
  f.terminal();
  expect(provider.liveWritable?.()).toBe(false);
  expect(onSaveState).toHaveBeenLastCalledWith("read-only", 1, "status", undefined, "reconnecting");
  await provider.close();
});

it.each([401, 403, 404])(
  "retries desktop admission status %s while access is active",
  async (status) => {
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
    f.request.mockResolvedValue(new Response(null, { status }));
    vi.useFakeTimers();
    const openSocket = vi.fn();
    const manager = actual.createNamedLiveBrowserTransport({ ...options, openSocket });
    cleanup.push(async () => manager.close());
    const session = manager.select(selected);
    await session.reconnect();
    expect(session.state()).toMatchObject({ status: "disconnected", reason: "connection-failed" });
    expect(f.request).toHaveBeenCalledTimes(2);
    for (const [index, delay] of [250, 500, 1_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(f.request).toHaveBeenCalledTimes(index + 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.request).toHaveBeenCalledTimes(index + 3);
      expect(session.state()).toMatchObject({
        status: "disconnected",
        reason: "connection-failed",
      });
    }
    expect(openSocket).not.toHaveBeenCalled();
    session.close();
    expect(vi.getTimerCount()).toBe(0);
    await provider.close();
  },
);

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

const formatOffReason =
  "The server turned off the newer note format this page uses. Ask the server's operator to turn it back on.";

it.each([
  ["the open", () => Response.json({ ok: false, code: "note-format-off" }, { status: 409 })],
  ["the socket", undefined],
] as const)(
  "ends the open on a note whose format the server turned off when %s refuses it, without waiting for the host",
  async (_where, refusal) => {
    const f = fixture();
    if (refusal) f.request.mockResolvedValueOnce(refusal());
    else {
      f.session.reconnect = async () => {};
      const state = f.session.state;
      f.session.state = () => ({ ...state(), reason: "note-format-off" });
    }
    const opened = f.capture.openYDocSession({
      path: "docs/a.md",
      contentKind: "richdoc",
      onRemoteUpdate: vi.fn(),
    });
    await expect(opened).rejects.toMatchObject({
      waiting: {
        state: "host-refused",
        message: `dohc could not open this page for editing. ${formatOffReason}`,
        reason: formatOffReason,
      },
    });
    expect(
      ((await opened.catch((error: unknown) => error)) as SharedDocumentWaitingError).waiting,
    ).not.toHaveProperty("awaitsHost");
    expect(f.request).toHaveBeenCalledOnce();
  },
);

it("stops reconnecting once the server refuses a note whose format it turned off", async () => {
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
  f.request.mockResolvedValue(
    Response.json({ ok: false, code: "note-format-off" }, { status: 409 }),
  );
  vi.useFakeTimers();
  const openSocket = vi.fn();
  const manager = actual.createNamedLiveBrowserTransport({ ...options, openSocket });
  cleanup.push(async () => manager.close());
  const session = manager.select(selected);
  await session.reconnect();
  expect(session.state()).toMatchObject({ status: "disconnected", reason: "note-format-off" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(openSocket).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await provider.close();
});

it("selects the named binding from its own desktop admission and fences a changed reconnect grant", async () => {
  const f = fixture();
  const provider = await f.capture.openYDocSession({
    path: "docs/a.md",
    contentKind: "richdoc",
    onRemoteUpdate: vi.fn(),
  });
  const selection = {
    accountId: "reader",
    workspaceId: "named:grant",
    grantId: "grant",
    objectId: "object",
  };
  expect(f.select).toHaveBeenCalledExactlyOnceWith(selection);
  const { authorize } = transport.factory.mock.calls[0]![0];
  const first = await authorize(selection, new AbortController().signal);
  expect(first.ticketToken).toBe("a".repeat(64));
  const original = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (...args) => {
    const body = await (await original(...args)).json();
    return Response.json({ ...body, grantId: "other-grant", workspaceId: "named:other-grant" });
  });
  await expect(authorize(selection, new AbortController().signal)).rejects.toThrow(
    "The shared file changed",
  );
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
