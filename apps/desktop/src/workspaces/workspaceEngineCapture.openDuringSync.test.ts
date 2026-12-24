import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { VERSIONED_METHOD, YdocOpenTimedOutError } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { openedLocalState } from "../testing/preparedLocalState";
import { createEngineYDocSessionIpc } from "./engineYDocSessionIpc";
import { createTestScratch } from "./testTemp";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";

const WORKSPACE_ID = "open-during-sync-test";

// A home with `pulled.md`, `other.md` and `third.md`. `sync` pulls one page that
// writes `pulled.md`; its full check runs until `endCheck`, then the page commits.
async function home() {
  const rootPath = await createTestScratch("dohc-open-during-sync-");
  await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath });
  const loopback = new VersionedLoopbackEngine();
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(rootPath, path)), { recursive: true });
    await writeFile(join(rootPath, path), text);
  };
  for (const path of ["pulled.md", "other.md", "third.md"]) {
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path,
      text: path,
      origin: "sync",
    });
    if (path !== "pulled.md") await write(path, path);
  }
  const events: string[] = [];
  const opened = new Map<string, string>();
  const heldOpens = new Map<string, Promise<void>>();
  // How a path's next open fails, and engine methods that fail until removed.
  const failsOnce = new Map<string, Error>();
  const refused = new Set<string>();
  const heldReads = new Map<string, Promise<void>>();
  let check: PromiseWithResolvers<void> | null = null;
  const checked = Promise.withResolvers<void>();
  const capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath,
    attachmentId: Symbol("open-during-sync"),
    onError: () => undefined,
    rustEngineSessions: mockDaemonSessions({
      rootPath,
      workspaceId: WORKSPACE_ID,
      loopback,
      beforeRequest: async (request) => {
        if (refused.has(request.method)) throw new Error("refused");
        const { path } = (request.params ?? {}) as { path?: string };
        if (request.method === VERSIONED_METHOD.textRead && path) await heldReads.get(path);
        if (request.method !== "capture.reconcile" || !check) return;
        events.push("check");
        await check.promise;
      },
      afterRequest: (request) => {
        if (request.method === "capture.reconcile") checked.resolve();
      },
    }),
    openRustYDocProviderSession: async (options) => {
      events.push(`opening ${options.path}`);
      opened.set(options.path, options.versionId);
      await heldOpens.get(options.path);
      const failure = failsOnce.get(options.path);
      failsOnce.delete(options.path);
      if (failure) throw failure;
      const doc = new Y.Doc();
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        path: options.path,
        contentKind: options.contentKind,
        head: "present",
        lineage: "absent",
        unsettled: false,
        applyLocalUpdate: async () => undefined,
        evict: async () => undefined,
        close: async () => void events.push(`closed ${options.path}`),
        settleNow: async () => ({ content: options.path, materialized: true }),
      } as never;
    },
  });
  const open = (path: string) =>
    capture
      .openYDocSession({ path, fromEditor: true, onRemoteUpdate: () => undefined })
      .then((session) => {
        events.push(`opened ${path}`);
        return session;
      });
  const sync = (pages = 1) => {
    check = Promise.withResolvers<void>();
    return capture.runRelaySync(async (materializePage) => {
      for (let page = 0; page < pages; page += 1) {
        await materializePage([
          { versionId: "main", path: "pulled.md", operation: "write", contentKind: "text" },
        ]);
        events.push("commit");
      }
    });
  };
  return {
    rootPath,
    capture,
    events,
    heldOpens,
    heldReads,
    failsOnce,
    opened,
    refused,
    open,
    sync,
    write,
    checking: () => vi.waitFor(() => expect(events).toContain("check")),
    checked: checked.promise,
    endCheck: (error?: Error) => (error ? check!.reject(error) : check!.resolve()),
  };
}

// Long enough for anything free to run to have run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

it("opens notes while a sync's full check runs, past background work", async () => {
  const { capture, events, open, sync, checking, endCheck } = await home();
  try {
    const synced = sync();
    const waiting = open("other.md");
    await checking();
    await waiting;
    capture.observeFileEvents([{ path: "pulled.md", operation: "update" }]);
    await open("third.md");
    expect(events).not.toContain("commit");
    endCheck();
    await synced;
    expect(events.at(-1)).toBe("commit");
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("keeps a note waiting for the check when the check may still change it", async () => {
  const { capture, events, open, sync, write, checking, endCheck } = await home();
  try {
    const synced = sync();
    await checking();
    const pulled = open("pulled.md");
    await write("other.md", "changed outside dohc");
    const changed = open("other.md");
    await write("new.md", "not in History yet");
    const unrecorded = open("new.md");
    await settle();
    expect(events).toEqual(["check"]);
    endCheck();
    await Promise.all([synced, pulled, changed, unrecorded]);
    expect(events.indexOf("commit")).toBeLessThan(events.indexOf("opening pulled.md"));
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("keeps a note waiting for the check while its last session is unfinished", async () => {
  const { capture, events, refused, open, sync, write, checking, endCheck } = await home();
  try {
    await open("third.md");
    const other = await open("other.md");
    // Its close cannot record a change made outside dohc, which is then undone.
    await write("other.md", "changed outside dohc");
    capture.noteWriteDeferred("other.md");
    await settle();
    refused.add("capture.flush");
    await other.close({ settle: false });
    refused.clear();
    await write("other.md", "other.md");
    events.length = 0;

    const synced = sync();
    await checking();
    const again = [open("third.md"), open("other.md")];
    await settle();
    expect(events).toEqual(["check"]);
    endCheck();
    await Promise.all([synced, ...again]);
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("opens a note in its turn when opening it during the check fails", async () => {
  const { capture, events, failsOnce, open, sync, checking, endCheck } = await home();
  try {
    failsOnce.set("other.md", new Error("the engine is busy"));
    const synced = sync();
    await checking();
    const other = open("other.md");
    await vi.waitFor(() => expect(events).toContain("opening other.md"));
    await settle();
    expect(events).toEqual(["check", "opening other.md"]);
    endCheck();
    await Promise.all([synced, other]);
    expect(events.slice(2)).toEqual(["commit", "opening other.md", "opened other.md"]);
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("says the engine may hold a note when its early open got no reply and its turn is called off", async () => {
  const { capture, events, failsOnce, open, sync, checking, endCheck } = await home();
  const noReply = new YdocOpenTimedOutError("other.md", 5_000, new Error("no reply"));
  try {
    failsOnce.set("other.md", noReply);
    const synced = sync();
    await checking();
    const other = open("other.md").catch((error: unknown) => error);
    await vi.waitFor(() => expect(events).toContain("opening other.md"));
    await settle();
    const copying = capture.holdLiveSessionsForCopy();
    endCheck();
    expect(await other).toBe(noReply);
    await synced;
    (await copying)();
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("starts no early open once the check has ended", async () => {
  const { capture, events, heldReads, open, sync, checking, checked, endCheck } = await home();
  const read = Promise.withResolvers<void>();
  try {
    const synced = sync();
    await checking();
    heldReads.set("other.md", read.promise);
    const other = open("other.md");
    await settle();
    endCheck();
    await checked;
    await settle();
    read.resolve();
    await Promise.all([synced, other]);
    expect(events).toEqual(["check", "commit", "opening other.md", "opened other.md"]);
  } finally {
    read.resolve();
    endCheck();
    await capture.stop();
  }
});

it("keeps an agent's edit to a closed note waiting for the check, and not the editor", async () => {
  const { rootPath, capture, events, sync, checking, endCheck } = await home();
  const attachmentId = Symbol("open-during-sync-window");
  const workspace = { workspaceId: WORKSPACE_ID, rootPath, attachmentId };
  const ipc = createEngineYDocSessionIpc({
    localPersonId: () => "person-local",
    sessionFor: () => ({
      workspaceId: WORKSPACE_ID,
      attachmentId,
      generation: 1,
      isCurrent: () => true,
    }),
    authorities: { isCurrentAttachment: () => true },
    acquireWorkspace: () => ({
      workspace,
      assertCurrent: () => undefined,
      release: () => undefined,
    }),
    captureFor: () => capture,
    ensureCaptureFor: async () => undefined,
    isSharedView: () => false,
    resolveDocumentPath: async (_workspace, path) => path,
    onError: () => undefined,
  });
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: () => undefined,
    once() {
      return this;
    },
  };
  try {
    const synced = sync();
    await checking();
    const editor = await ipc.open(sender, {
      workspaceId: WORKSPACE_ID,
      sessionId: "editor",
      path: "third.md",
    });
    expect(editor.available).toBe(true);
    const edited = ipc.editLiveDocument(
      { workspaceId: WORKSPACE_ID, path: "other.md", kind: "richdoc" },
      async () => void events.push("edited other.md"),
    );
    await settle();
    expect(events).toEqual(["check", "opening third.md"]);
    endCheck();
    await Promise.all([synced, edited]);
    expect(events.indexOf("commit")).toBeLessThan(events.indexOf("opening other.md"));
    expect(events).toContain("edited other.md");
  } finally {
    endCheck();
    await capture.stop();
  }
});

it("keeps a note behind a version switch asked for before it", async () => {
  const { capture, events, opened, open, sync, checking, endCheck } = await home();
  try {
    const synced = sync();
    await checking();
    const early = open("third.md");
    const created = capture.createVersion("Draft");
    const late = open("other.md");
    await early;
    await settle();
    expect(events).not.toContain("opening other.md");
    endCheck();
    await Promise.all([synced, late]);
    const { activeVersionId } = await created;
    expect(activeVersionId).not.toBe("main");
    expect(opened.get("third.md")).toBe("main");
    expect(events.indexOf("closed third.md")).toBeGreaterThan(events.indexOf("commit"));
    expect(opened.get("other.md")).toBe(activeVersionId);
  } finally {
    endCheck();
    await capture.stop();
  }
});

it.each(["the check ends", "the check fails"])(
  "holds the sync and later work for a note still opening when %s",
  async (end) => {
    const { capture, events, heldOpens, open, sync, checking, checked, endCheck } = await home();
    const held = Promise.withResolvers<void>();
    heldOpens.set("other.md", held.promise);
    try {
      let ended = false;
      const synced = sync(2)
        .catch((error: unknown) => error)
        .finally(() => (ended = true));
      await checking();
      const other = open("other.md");
      const third = open("third.md");
      const flushed = capture.flush().then(() => events.push("flushed"));
      await vi.waitFor(() => expect(events).toContain("opening other.md"));
      endCheck(end === "the check fails" ? new Error("check failed") : undefined);
      if (end === "the check ends") await checked;
      await settle();
      expect(ended).toBe(false);
      expect(events).toEqual(["check", "opening other.md"]);
      held.resolve();
      await Promise.all([other, third, flushed]);
      const failure = await synced;
      if (end === "the check fails") expect(String(failure)).toContain("check failed");
      else {
        expect(failure).toBeUndefined();
        // Only the note already opening holds the sync up.
        expect(events.indexOf("commit")).toBeLessThan(events.indexOf("opening third.md"));
      }
      expect(events.filter((event) => event.startsWith("opening"))).toHaveLength(2);
      expect(events.at(-1)).toBe("flushed");
    } finally {
      held.resolve();
      endCheck();
      await capture.stop();
    }
  },
);

it("finishes a note opening during the check before stop returns, and opens no other", async () => {
  const { capture, events, heldOpens, open, sync, checking, endCheck } = await home();
  const held = Promise.withResolvers<void>();
  heldOpens.set("other.md", held.promise);
  const synced = sync().catch(() => undefined);
  await checking();
  const other = open("other.md");
  const third = expect(open("third.md")).rejects.toThrow();
  await vi.waitFor(() => expect(events).toContain("opening other.md"));
  let stopped = false;
  const stopping = capture.stop().then(() => (stopped = true));
  endCheck();
  await settle();
  expect(stopped).toBe(false);
  held.resolve();
  await Promise.all([synced, stopping, third, other.catch(() => undefined)]);
  expect(events).not.toContain("opening third.md");
});
