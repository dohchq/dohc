import { EngineYDocSaveStateEvent } from "../ipc/bridgeContract";
import { engineSaveState } from "./engineYDocSaveState";
import { DaemonRefusalError, type ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";
import * as Y from "yjs";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { SECRET_READ_DENIED_REASON } from "@dohc/security-contract/engine-path-floor";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  documentEditUpdate,
  documentMarkdown,
  markdownToYDoc,
  type DocumentEdit,
} from "@dohc/ydoc-projection";

import { type WorkspaceEngineYDocOpenedSession } from "./workspaceEngineCapture";
import {
  YDocSessionClosedError,
  type WorkspaceEngineYDocProviderSession,
} from "./restartSafeYDocSession";
import {
  createEngineYDocSessionIpc,
  DOCUMENT_EDIT_SHARED_WARNING,
  LiveDocumentEditAppliedError,
  NOTE_FORMAT_ONE_WAITING_MESSAGE,
  type EngineYDocIpcSender,
  type EngineYDocSessionCapture,
} from "./engineYDocSessionIpc";
import { CHANNELS } from "../ipc/channels";
import { resolveWorkspaceDocument } from "./workspaceAssets";
import { forgettableWorkspace } from "../testing/forgettableWorkspace";
import type { RegistryEntry } from "./registryStore";
import { windowShowsWorkspace } from "../window/workspaceWindowReuse";

import { deferred } from "../testing/deferred";

const AUTHORITY_ID = Symbol("attachment-a");

class FakeSender implements EngineYDocIpcSender {
  readonly sent: Array<{ channel: string; payload: unknown }> = [];

  constructor(readonly id: number) {}

  isDestroyed(): boolean {
    return false;
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload });
  }

  once(): this {
    return this;
  }
}

function asset(id: string, ref = `assets/${id}.png`): ArtifactAssetDescriptor {
  return {
    id,
    mimeType: "image/png",
    created: 1,
    ref,
    sha256: "a".repeat(64),
  };
}

function providerSession(
  input: Partial<WorkspaceEngineYDocOpenedSession> = {},
): WorkspaceEngineYDocOpenedSession {
  const base = {
    doc: new Y.Doc(),
    initialUpdate: new Uint8Array(),
    path: "notes/a.md",
    contentKind: "richdoc",
    lineageAtOpen: "absent",
    settleNow: vi.fn(async () => {
      throw new Error("settleNow is not used by this IPC adapter fixture");
    }),
    applyLocalUpdate: vi.fn((_update, onArmed) => onArmed?.()),
    applyDecidedLocalUpdate: vi.fn(async () => false),
    putSceneAsset: vi.fn(async (file) => ({
      status: "stored" as const,
      asset: {
        id: file.id,
        mimeType: file.mimeType,
        created: file.created,
        ref: "assets/excalidraw/added.png",
        sha256: "c".repeat(64),
      },
    })),
    refreshArtifactAssets: vi.fn(async () => []),
    readArtifactAsset: vi.fn(async (descriptor) => ({
      descriptor,
      bytes: new Uint8Array([1, 2, 3]),
    })),
    close: vi.fn(async () => undefined),
  } satisfies WorkspaceEngineYDocOpenedSession;
  return Object.assign(base, input);
}

function workspaceAuthority(workspaceId: string) {
  return {
    workspace: {
      workspaceId,
      rootPath: "C:/workspace",
      attachmentId: AUTHORITY_ID,
    },
    assertCurrent: vi.fn(),
    release: vi.fn(),
  };
}

interface TestHarnessOptions {
  rootPath?: string;
  resolveDocumentPath?: (
    workspace: { workspaceId: string; rootPath: string; attachmentId: symbol },
    path: string,
    access: "read" | "write",
  ) => Promise<string | null>;
  rendererWorkspaceId?: string;
  sharedCaptureFor?: Parameters<typeof createEngineYDocSessionIpc>[0]["sharedCaptureFor"];
  ownerDraftState?: Parameters<typeof createEngineYDocSessionIpc>[0]["ownerDraftState"];
  releaseIdleLiveHosting?: Parameters<
    typeof createEngineYDocSessionIpc
  >[0]["releaseIdleLiveHosting"];
  livePaused?: (
    workspaceId: string,
    binding: { readonly objectId: string; readonly lineageClaimId: string },
  ) => boolean;
}

function rendererSession(
  generationOf: () => number = () => 1,
  isAvailable: () => boolean = () => true,
  workspaceId = "workspace-1",
) {
  const generation = generationOf();
  return {
    workspaceId,
    attachmentId: AUTHORITY_ID,
    generation,
    isCurrent: () => isAvailable() && generationOf() === generation,
  };
}

// These tests open the workspace once, so a window's attachment is the current one.
const currentAttachments = { isCurrentAttachment: () => true };

function harness(session = providerSession(), options: TestHarnessOptions = {}) {
  const resolveDocumentPath =
    options.resolveDocumentPath ?? (async (_workspace, path: string) => path);
  let generation = 1;
  let retired = false;
  let readOnly = false;
  let capturedOpen: Parameters<EngineYDocSessionCapture["openYDocSession"]>[0] | undefined;
  const capture: EngineYDocSessionCapture = {
    openYDocSession: vi.fn(async (input) => {
      capturedOpen = input;
      return session;
    }),
  };
  const onAgentEditShown = vi.fn();
  const ipc = createEngineYDocSessionIpc({
    onAgentEditShown,
    localPersonId: () => "person-local",
    sessionFor: () =>
      retired
        ? undefined
        : rendererSession(
            () => generation,
            () => !retired,
            options.rendererWorkspaceId,
          ),
    authorities: currentAttachments,
    acquireWorkspace: (workspaceId: string) => {
      const authority = workspaceAuthority(workspaceId);
      return options.rootPath === undefined
        ? authority
        : { ...authority, workspace: { ...authority.workspace, rootPath: options.rootPath } };
    },
    captureFor: () => capture,
    ensureCaptureFor: vi.fn(async () => undefined),
    isSharedView: () => readOnly,
    sharedCaptureFor: options.sharedCaptureFor,
    ownerDraftState: options.ownerDraftState,
    releaseIdleLiveHosting: options.releaseIdleLiveHosting,
    livePaused: options.livePaused,
    resolveDocumentPath,
    onError: vi.fn(),
  });
  return {
    ipc,
    capture,
    onAgentEditShown,
    session,
    capturedOpen: () => capturedOpen,
    setGeneration: (next: number) => {
      generation = next;
    },
    retireSession: () => {
      retired = true;
    },
    setReadOnly: (next: boolean) => {
      readOnly = next;
    },
  };
}

const openPayload = {
  workspaceId: "workspace-1",
  sessionId: "renderer-session-1",
  path: "notes/a.md",
};
const DOCUMENT = { workspaceId: openPayload.workspaceId, path: openPayload.path };

function sendEdit(
  h: ReturnType<typeof harness>,
  sender: FakeSender,
  seq: number,
  update = new Uint8Array([1]),
) {
  return h.ipc.applyUpdate(sender, {
    sessionId: openPayload.sessionId,
    update,
    lineageGeneration: 1,
    requestId: "11111111-1111-4111-8111-111111111111",
    seq,
  });
}

describe("engine Y.Doc IPC adapter", () => {
  it("delivers a head in the same event as the update it was read with, only to the current renderer session", async () => {
    const sender = new FakeSender(7);
    const h = harness(providerSession());
    await h.ipc.open(sender, openPayload);
    const opened = h.capturedOpen()!;
    const update = new Uint8Array([1, 2, 3]);
    opened.onRemoteUpdate(update, { sha256: "a".repeat(64) });
    expect(sender.sent.at(-1)).toEqual({
      channel: CHANNELS.engineYDocRemoteUpdate,
      payload: {
        sessionId: openPayload.sessionId,
        update,
        head: { sha256: "a".repeat(64) },
        lineageGeneration: 1,
      },
    });
    opened.onRemoteUpdate(new Uint8Array([0, 0]), { sha256: null });
    expect(sender.sent.at(-1)?.payload).toMatchObject({ head: { sha256: null } });
    opened.onRemoteUpdate(new Uint8Array([0, 0]), { sha256: "b".repeat(64), committed: true });
    expect(sender.sent.at(-1)?.payload).toMatchObject({
      head: { sha256: "b".repeat(64), committed: true },
    });
    opened.onRemoteUpdate(new Uint8Array([4]));
    expect(sender.sent.at(-1)?.payload).not.toHaveProperty("head");
    const sent = sender.sent.length;
    h.setGeneration(2);
    opened.onRemoteUpdate(new Uint8Array([5]), { sha256: "b".repeat(64) });
    expect(sender.sent).toHaveLength(sent);
    await h.ipc.shutdown();
  });

  it("routes shared Markdown through the named provider and pauses when that host stops", async () => {
    let live = true;
    const shared = Object.assign(providerSession(), { liveWritable: () => live });
    const open = vi.fn(async () => shared);
    const h = harness(providerSession(), {
      sharedCaptureFor: async () => ({ openYDocSession: open }),
    });
    h.setReadOnly(true);
    const sender = new FakeSender(7);
    expect(h.ipc.showsLive(AUTHORITY_ID, openPayload.path)).toBe(false);
    const opened = await h.ipc.open(sender, openPayload);
    expect(opened.available).toBe(true);
    expect(h.capture.openYDocSession).not.toHaveBeenCalled();
    expect(h.ipc.showsLive(AUTHORITY_ID, openPayload.path)).toBe(true);
    expect(h.ipc.showsLive(Symbol("other attachment"), openPayload.path)).toBe(false);
    expect(h.ipc.showsLive(AUTHORITY_ID, `other-${openPayload.path}`)).toBe(false);
    const update = new Uint8Array([0, 0]);
    expect(sendEdit(h, sender, 1, update)).toEqual({ accepted: true });
    expect(shared.applyLocalUpdate).toHaveBeenCalledOnce();
    live = false;
    expect(h.ipc.showsLive(AUTHORITY_ID, openPayload.path)).toBe(false);
    expect(sendEdit(h, sender, 2, update)).toEqual({
      accepted: false,
      reason: "read-only",
    });
    expect(shared.applyLocalUpdate).toHaveBeenCalledOnce();
    await h.ipc.shutdown();
  });

  it("retires shared admission when the renderer switches workspaces", async () => {
    const pending = deferred<EngineYDocSessionCapture | null>();
    const entered = deferred<void>();
    const shared = { openYDocSession: vi.fn(async () => providerSession()) };
    const h = harness(providerSession(), {
      sharedCaptureFor: () => {
        entered.resolve();
        return pending.promise;
      },
    });
    h.setReadOnly(true);
    const opening = h.ipc.open(new FakeSender(7), openPayload);
    await entered.promise;
    h.retireSession();
    pending.resolve(shared);
    expect((await opening).available).toBe(false);
    expect(shared.openYDocSession).not.toHaveBeenCalled();
    expect(h.capture.openYDocSession).not.toHaveBeenCalled();
  });

  it("hands the existing session to main only after its journal flush and keeps the renderer held until completion", async () => {
    const flush = deferred<void>();
    const nativeOwner = {
      onSettlementWanted: () => () => {},
      onDurableLocalChange: vi.fn(() => () => {}),
      sessionId: "native-existing",
      flush: vi.fn(() => flush.promise),
      refresh: vi.fn(async () => undefined),
      applyRemoteUpdate: vi.fn(async (_update: Uint8Array) => undefined),
      resyncIfNeeded: vi.fn(async () => undefined),
    };
    const h = harness(
      providerSession({
        nativeOwner,
        objectId: "object",
        versionId: "main",
        lineageClaimId: "a".repeat(64),
      }),
    );
    const sender = new FakeSender(7);
    await h.ipc.open(sender, openPayload);
    const owner = await h.ipc.existingOwner({
      workspaceId: "workspace-1",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "notes/a.md",
      selectorPaths: ["notes/a.md"],
      restoreFenceGeneration: 1,
    });
    const payload = { sessionId: openPayload.sessionId, lineageGeneration: 1 };
    // An old flush finishing after cancellation cannot unlock the next handoff.
    const cancelled = new AbortController();
    const first = owner.prepareHandoff(cancelled.signal);
    const oldFlush = deferred<void>();
    nativeOwner.flush.mockImplementationOnce(() => oldFlush.promise);
    const stale = h.ipc.prepareOwnerHandoff(sender, payload);
    cancelled.abort(new Error("handing off later"));
    await expect(first).rejects.toThrow("handing off later");
    expect(() => h.capturedOpen()?.assertRecordWritable?.()).not.toThrow();
    const prepared = owner.prepareHandoff(new AbortController().signal);
    oldFlush.resolve();
    await expect(stale).rejects.toThrow("Owner handoff session changed.");
    expect(sender.sent.at(-1)?.payload).toEqual(payload);
    expect(() => h.capturedOpen()?.assertRecordWritable?.()).toThrow("Try again");
    await expect(h.ipc.prepareOwnerHandoff(new FakeSender(9), payload)).rejects.toThrow();
    await expect(
      h.ipc.prepareOwnerHandoff(sender, { ...payload, lineageGeneration: 2 }),
    ).rejects.toThrow();
    let released = false;
    const holding = h.ipc.prepareOwnerHandoff(sender, payload).then(() => {
      released = true;
    });
    expect(nativeOwner.flush).toHaveBeenCalledTimes(2);
    flush.resolve();
    await prepared;
    expect(released).toBe(false);
    await owner.finishHandoff(true);
    await holding;
    expect(released).toBe(true);
    expect(() => h.capturedOpen()?.assertRecordWritable?.()).not.toThrow();
    const updates = Array.from({ length: 100 }, (_, index) => new Uint8Array([index, 0]));
    for (const update of updates) await owner.remoteApplied(update);
    expect(nativeOwner.refresh).not.toHaveBeenCalled();
    expect(nativeOwner.applyRemoteUpdate.mock.calls.map(([update]) => update)).toEqual(updates);
    h.setGeneration(2);
    expect(() => owner.assertCurrent()).toThrow();
    await expect(owner.remoteApplied(new Uint8Array([0, 0]))).rejects.toThrow();
    expect(nativeOwner.applyRemoteUpdate).toHaveBeenCalledTimes(100);
  });

  it("opens the canonical session and applies updates through its save sequence", async () => {
    const sender = new FakeSender(7);
    const h = harness();

    const opened = await h.ipc.open(sender, openPayload);

    expect(opened).toMatchObject({
      available: true,
      lineageGeneration: 1,
      artifactAssets: [],
    });
    expect(opened.initialUpdate).toBeInstanceOf(Uint8Array);
    expect(h.capturedOpen()).toMatchObject({
      path: "notes/a.md",
      contentKind: "richdoc",
    });
    await expect(
      h.ipc.fileMutationPort().withDocumentUnowned(AUTHORITY_ID, "notes/a.md", async () => true),
    ).rejects.toThrow(
      "The engine owns this live document. Close its editor before writing the file directly.",
    );

    expect(sendEdit(h, sender, 4)).toEqual({ accepted: true });
    h.capturedOpen()?.onSaveState?.("settling", 9, "start");
    h.capturedOpen()?.onSaveState?.("saved", 9, "outcome");
    expect(sender.sent.slice(-2).map(({ payload }) => payload)).toEqual([
      {
        sessionId: openPayload.sessionId,
        ...DOCUMENT,
        typingUnresolved: false,
        ...engineSaveState("settling"),
        seq: 4,
      },
      {
        sessionId: openPayload.sessionId,
        ...DOCUMENT,
        typingUnresolved: false,
        ...engineSaveState("saved"),
        seq: 4,
      },
    ]);
  });

  it("changes no live editing while an editor has the file by the disk's name for its folder", async () => {
    const sender = new FakeSender(7);
    const h = harness(providerSession(), {
      resolveDocumentPath: async (_workspace, path) => path.replace(/^Notes\//, "notes/"),
    });
    await h.ipc.open(sender, openPayload);
    const change = vi.fn(async () => true);
    const { workspace } = workspaceAuthority("workspace-1");
    const changed = () => h.ipc.withLiveEditingChange(workspace, "Notes/a.md", change);

    await expect(changed()).rejects.toThrow("notes/a.md is open in an editor");
    expect(change).not.toHaveBeenCalled();

    await h.ipc.close(sender, { sessionId: openPayload.sessionId });
    await expect(changed()).resolves.toBe(true);
  });

  it("refuses an open outside the renderer session's workspace", async () => {
    const sender = new FakeSender(7);
    const h = harness(providerSession(), {
      rendererWorkspaceId: "workspace-2",
    });

    await expect(h.ipc.open(sender, openPayload)).resolves.toEqual({
      available: false,
    });
    expect(h.capture.openYDocSession).not.toHaveBeenCalled();
  });

  it("refuses a Markdown leaf alias to a scene", async () => {
    const requestedPath = "alias/note.md";
    const canonicalPath = "drawings/scene.excalidraw";
    const sender = new FakeSender(7);
    const resolveDocumentPath = vi.fn(async () => canonicalPath);
    const h = harness(providerSession({ path: canonicalPath, contentKind: "scene" }), {
      resolveDocumentPath,
    });

    await expect(h.ipc.open(sender, { ...openPayload, path: requestedPath })).resolves.toEqual({
      available: false,
      documentUnavailable: true,
    });

    expect(resolveDocumentPath).toHaveBeenCalledOnce();
    expect(h.capture.openYDocSession).not.toHaveBeenCalled();
  });

  it("refuses a direct mutation while a canonical session is opening", async () => {
    const sender = new FakeSender(7);
    const openingEntered = deferred<void>();
    const providerReady = deferred<WorkspaceEngineYDocProviderSession>();
    const { ipc, capture } = harness();
    vi.mocked(capture.openYDocSession).mockImplementation(() => {
      openingEntered.resolve();
      return providerReady.promise;
    });

    const opening = ipc.open(sender, openPayload);
    await openingEntered.promise;
    const mutation = vi.fn(async () => undefined);
    await expect(
      ipc.fileMutationPort().withDocumentUnowned(AUTHORITY_ID, "notes/a.md", mutation),
    ).rejects.toThrow(
      "The engine owns this live document. Close its editor before writing the file directly.",
    );
    expect(mutation).not.toHaveBeenCalled();

    providerReady.resolve(providerSession());
    await expect(opening).resolves.toMatchObject({ available: true });
  });

  it("rechecks shared-view and deletion policy before every update", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);

    h.setReadOnly(true);
    expect(sendEdit(h, sender, 5)).toEqual({ accepted: false, reason: "read-only" });
    expect(sender.sent.at(-1)?.payload).toEqual({
      sessionId: openPayload.sessionId,
      ...DOCUMENT,
      typingUnresolved: false,
      ...engineSaveState("read-only"),
      seq: 5,
      readOnlyCause: "reconnecting",
    });

    h.setReadOnly(false);
    h.ipc.fileMutationPort().markDeletedUnderPath(AUTHORITY_ID, "notes");
    expect(sender.sent.at(-1)?.payload).toEqual({
      sessionId: openPayload.sessionId,
      ...DOCUMENT,
      typingUnresolved: false,
      ...engineSaveState("deleted"),
      seq: 0,
    });
    expect(sendEdit(h, sender, 6, new Uint8Array([2]))).toEqual({
      accepted: false,
      reason: "deleted",
    });
    expect(h.session.applyLocalUpdate).not.toHaveBeenCalled();
  });

  it("says an open page with nothing unsaved was deleted outside dohc", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);

    const before = sender.sent.length;
    // A deleted folder's own facts name each file in it.
    h.ipc.noteDeletedOutside(AUTHORITY_ID, "notes");
    expect(sender.sent).toHaveLength(before);
    h.ipc.noteDeletedOutside(AUTHORITY_ID, openPayload.path);
    expect(sender.sent.at(-1)?.payload).toEqual({
      sessionId: openPayload.sessionId,
      ...DOCUMENT,
      typingUnresolved: false,
      ...engineSaveState("deleted"),
      seq: 0,
    });
  });

  it("keeps the edits of a page deleted outside dohc so Save it again can put it back", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);
    expect(sendEdit(h, sender, 1)).toEqual({ accepted: true });

    h.ipc.noteDeletedOutside(AUTHORITY_ID, openPayload.path);
    expect(sender.sent.at(-1)?.payload).toMatchObject({
      ...engineSaveState("error"),
      saveFailure: { reason: "deleted" },
    });
    expect(sendEdit(h, sender, 2, new Uint8Array([2]))).toEqual({ accepted: true });
  });

  it("lets an agent edit a page a version change released after its tab failed to close", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);
    vi.mocked(h.session.close).mockRejectedValue(new Error("conflict-stale-target"));
    await h.ipc.close(sender, { sessionId: openPayload.sessionId });
    const edit = () =>
      h.ipc.editLiveDocument({ ...DOCUMENT, kind: "richdoc" }, async () => "edited");
    await expect(edit()).rejects.toThrow("opened in an editor");
    h.capturedOpen()?.onReleased?.();
    vi.mocked(h.session.close).mockResolvedValue(undefined);
    await expect(edit()).resolves.toMatchObject({ result: "edited" });
  });

  it("does not count an edit the session refused as received", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);
    vi.mocked(h.session.applyLocalUpdate).mockImplementationOnce(() => {
      throw new YDocSessionClosedError(openPayload.path);
    });
    const refused = sendEdit(h, sender, 1);
    expect(refused).toEqual({ accepted: false, reason: "session-unavailable" });
    // Nothing is unsaved here, so the page reads as deleted, not as a failed save.
    h.ipc.noteDeletedOutside(AUTHORITY_ID, openPayload.path);
    expect(sender.sent.at(-1)?.payload).toMatchObject(engineSaveState("deleted"));
  });

  it("lets go of a page moved outside dohc only when nothing is unsaved", async () => {
    const sender = new FakeSender(7);
    const saved = harness();
    await saved.ipc.open(sender, openPayload);
    // The watcher can report the old path gone first.
    saved.ipc.noteDeletedOutside(AUTHORITY_ID, openPayload.path);
    expect(saved.session.close).not.toHaveBeenCalled();
    saved.ipc.noteMovedOutside(AUTHORITY_ID, openPayload.path);
    expect(saved.session.close).toHaveBeenCalledOnce();
    expect(sendEdit(saved, sender, 1)).toEqual({ accepted: false, reason: "deleted" });

    const unsaved = harness();
    await unsaved.ipc.open(sender, openPayload);
    expect(sendEdit(unsaved, sender, 1)).toEqual({ accepted: true });
    unsaved.ipc.noteMovedOutside(AUTHORITY_ID, openPayload.path);
    expect(unsaved.session.close).not.toHaveBeenCalled();
  });

  it("derives asset access from the exact sender, generation, and pinned descriptor", async () => {
    const pinned = asset("image");
    const sender = new FakeSender(7);
    const foreign = new FakeSender(7);
    const h = harness(providerSession({ artifactAssets: [pinned] }));
    await h.ipc.open(sender, openPayload);

    await expect(
      h.ipc.readArtifactAsset(foreign, {
        sessionId: openPayload.sessionId,
        descriptor: pinned,
      }),
    ).rejects.toThrow("no longer available");
    await expect(
      h.ipc.readArtifactAsset(sender, {
        sessionId: openPayload.sessionId,
        descriptor: { ...pinned, sha256: "b".repeat(64) },
      }),
    ).rejects.toThrow("does not reference artifact asset image");

    h.ipc.fileMutationPort().markDeletedUnderPath(AUTHORITY_ID, "notes/a.md");
    await expect(
      h.ipc.readArtifactAsset(sender, {
        sessionId: openPayload.sessionId,
        descriptor: pinned,
      }),
    ).resolves.toMatchObject({ descriptor: pinned });

    h.setGeneration(2);
    await expect(
      h.ipc.readArtifactAsset(sender, {
        sessionId: openPayload.sessionId,
        descriptor: pinned,
      }),
    ).rejects.toThrow("no longer available");
  });

  it("stores an image for the open sketch, and reads it back", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);
    const image = {
      workspaceId: openPayload.workspaceId,
      sessionId: openPayload.sessionId,
      id: "added",
      mimeType: "image/png",
      created: 4,
      bytes: new Uint8Array([1, 2, 3]),
      reservedBytes: 9,
    };
    const added = await h.ipc.addImage(sender, image);
    if (added.status !== "stored") throw new Error(added.status);
    const { workspaceId: _workspaceId, sessionId, ...file } = image;
    expect(h.session.putSceneAsset).toHaveBeenCalledExactlyOnceWith(file);
    await expect(
      h.ipc.readArtifactAsset(sender, { sessionId, descriptor: added.asset }),
    ).resolves.toMatchObject({ descriptor: added.asset });
    expect(h.session.refreshArtifactAssets).not.toHaveBeenCalled();

    vi.mocked(h.session.putSceneAsset).mockResolvedValueOnce({
      status: "tooLarge",
      actualBytes: 12,
      limitBytes: 10,
    });
    expect(await h.ipc.addImage(sender, image)).toEqual({
      status: "too-large",
      actualBytes: 12,
      limitBytes: 10,
    });
  });

  it("stores no image for another window, another workspace, or a closed or deleted sketch", async () => {
    const sender = new FakeSender(7);
    const h = harness();
    await h.ipc.open(sender, openPayload);
    const image = {
      workspaceId: openPayload.workspaceId,
      sessionId: openPayload.sessionId,
      id: "added",
      mimeType: "image/png",
      created: 4,
      bytes: new Uint8Array([1]),
      reservedBytes: 0,
    };
    const unavailable = { status: "unavailable" };
    vi.mocked(h.session.putSceneAsset).mockRejectedValueOnce(
      new YDocSessionClosedError(openPayload.path),
    );
    expect(await h.ipc.addImage(sender, image)).toEqual(unavailable);
    vi.mocked(h.session.putSceneAsset).mockClear();
    expect(await h.ipc.addImage(new FakeSender(7), image)).toEqual(unavailable);
    expect(await h.ipc.addImage(sender, { ...image, workspaceId: "workspace-2" })).toEqual(
      unavailable,
    );
    h.ipc.noteDeletedOutside(AUTHORITY_ID, openPayload.path);
    expect(await h.ipc.addImage(sender, image)).toEqual(unavailable);
    h.setGeneration(2);
    expect(await h.ipc.addImage(sender, image)).toEqual(unavailable);
    expect(h.session.putSceneAsset).not.toHaveBeenCalled();
  });

  it("reads an image another device added after the sketch opened here", async () => {
    const late = asset("late");
    const refreshArtifactAssets = vi.fn(async () => [late]);
    const h = harness(providerSession({ refreshArtifactAssets }));
    const sender = new FakeSender(7);
    await h.ipc.open(sender, openPayload);
    const read = { sessionId: openPayload.sessionId, descriptor: late };
    await expect(h.ipc.readArtifactAsset(sender, read)).resolves.toMatchObject({
      descriptor: late,
    });
    await h.ipc.readArtifactAsset(sender, read);
    expect(refreshArtifactAssets).toHaveBeenCalledOnce();
  });

  it("keeps duplicate document opens read-only until the owner releases them", async () => {
    const sender = new FakeSender(7);
    const openStarted = deferred<void>();
    const engineOpen = deferred<WorkspaceEngineYDocProviderSession>();
    const closeStarted = deferred<void>();
    const closeGate = deferred<void>();
    const close = vi.fn(async () => {
      closeStarted.resolve();
      await closeGate.promise;
    });
    const { ipc, capture } = harness();
    vi.mocked(capture.openYDocSession).mockImplementation(() => {
      openStarted.resolve();
      return engineOpen.promise;
    });

    const opening = ipc.open(sender, openPayload);
    await openStarted.promise;
    await expect(ipc.open(sender, { ...openPayload, sessionId: "while-opening" })).resolves.toEqual(
      {
        available: false,
        engineMayHoldDocument: true,
      },
    );

    engineOpen.resolve(providerSession({ close }));
    await expect(opening).resolves.toMatchObject({ available: true });
    await expect(ipc.open(sender, { ...openPayload, sessionId: "while-open" })).resolves.toEqual({
      available: false,
      engineMayHoldDocument: true,
    });

    const closing = ipc.close(sender, { sessionId: openPayload.sessionId });
    await closeStarted.promise;
    const replacement = ipc.open(sender, {
      ...openPayload,
      sessionId: "after-release",
    });
    expect(capture.openYDocSession).toHaveBeenCalledTimes(1);

    closeGate.resolve();
    await closing;
    await expect(replacement).resolves.toMatchObject({ available: true });
    expect(capture.openYDocSession).toHaveBeenCalledTimes(2);
  });

  const formatOneRefusal = (reason: "live" | "waiting") =>
    new DaemonRefusalError(
      { code: "OVERLOADED", message: `ydoc-note-format-one-${reason}`, retry: "afterBackoff" },
      undefined,
    );

  it("keeps the server hosting an old-format note whose changes haven't synced, and says so", async () => {
    const releaseIdleLiveHosting = vi.fn(async () => true);
    const h = harness(providerSession(), { releaseIdleLiveHosting });
    vi.mocked(h.capture.openYDocSession).mockRejectedValue(formatOneRefusal("waiting"));
    await expect(h.ipc.open(new FakeSender(7), openPayload)).resolves.toEqual({
      available: false,
      engineRefusedOpen: {
        detail: "OVERLOADED ydoc-note-format-one-waiting",
        message: NOTE_FORMAT_ONE_WAITING_MESSAGE,
      },
    });
    expect(releaseIdleLiveHosting).not.toHaveBeenCalled();
    expect(h.capture.openYDocSession).toHaveBeenCalledOnce();
    await h.ipc.shutdown();
  });

  it("refuses shared, unclassified, and invalid paths before opening a session", async () => {
    const sender = new FakeSender(7);
    const shared = harness();
    shared.setReadOnly(true);
    await expect(shared.ipc.open(sender, openPayload)).resolves.toEqual({
      available: false,
    });
    expect(shared.capture.openYDocSession).not.toHaveBeenCalled();

    const ordinary = harness();
    await expect(
      ordinary.ipc.open(sender, { ...openPayload, path: "notes/a.bin" }),
    ).resolves.toEqual({ available: false });
    await expect(
      ordinary.ipc.open(sender, { ...openPayload, path: "../escape.md" }),
    ).resolves.toEqual({ available: false });
    expect(ordinary.capture.openYDocSession).not.toHaveBeenCalled();
  });

  it("does not create a session after physical authority retires during capture startup", async () => {
    const sender = new FakeSender(7);
    const attachmentId = Symbol("attachment-a");
    const captureStarted = deferred<void>();
    const captureGate = deferred<void>();
    let captureAvailable = false;
    let authorityCurrent = true;
    const capture: EngineYDocSessionCapture = {
      openYDocSession: vi.fn(async () => providerSession()),
    };
    const authority = {
      workspace: {
        workspaceId: openPayload.workspaceId,
        rootPath: "C:/workspace",
        attachmentId,
      },
      assertCurrent: vi.fn(() => {
        if (!authorityCurrent) {
          throw new Error("workspace attachment is no longer current");
        }
      }),
      release: vi.fn(),
    };
    const ipc = createEngineYDocSessionIpc({
      localPersonId: () => "person-local",
      sessionFor: () => rendererSession(),
      authorities: currentAttachments,
      acquireWorkspace: () => authority,
      captureFor: () => (captureAvailable ? capture : null),
      ensureCaptureFor: vi.fn(async () => {
        captureStarted.resolve();
        await captureGate.promise;
        captureAvailable = true;
      }),
      isSharedView: () => false,
      resolveDocumentPath: async (_workspace, path) => path,
      onError: vi.fn(),
    });

    const opening = ipc.open(sender, openPayload);
    await captureStarted.promise;
    authorityCurrent = false;
    captureGate.resolve();

    await expect(opening).rejects.toThrow("workspace attachment is no longer current");
    expect(capture.openYDocSession).not.toHaveBeenCalled();
    expect(authority.release).toHaveBeenCalledOnce();
  });

  it("does not send a reader to the saved file when the owner draft lookup fails", async () => {
    const failure = new Error("draft lookup timed out");
    const h = harness(providerSession(), {
      ownerDraftState: async () => {
        throw failure;
      },
    });
    await expect(h.ipc.readDocument(DOCUMENT)).rejects.toBe(failure);
  });

  describe("main-side document edits", () => {
    const agentOrigin = {
      actorOriginId: "claude-code",
      attribution: { actorKind: "agent" as const, onBehalfOf: "local", depth: 0 },
    };
    type SettleResult = Awaited<ReturnType<WorkspaceEngineYDocProviderSession["settleNow"]>>;

    // A session over a real document: an applied update lands in its doc, the
    // way the capture's canonical doc takes a journaled update.
    function editableSession(trace: string[] = [], markdown = "# Plan\n\nBefore.") {
      const doc = markdownToYDoc(markdown);
      const session = providerSession({
        doc,
        applyDecidedLocalUpdate: vi.fn(async (decide, onArmed) => {
          const update = decide(doc);
          if (update === null) return false;
          trace.push("apply");
          Y.applyUpdate(doc, update);
          onArmed?.();
          return true;
        }),
        settleNow: vi.fn(async () => {
          trace.push("settle");
          return { materialized: true } as SettleResult;
        }),
        close: vi.fn(async () => {
          trace.push("close");
        }),
      });
      return session;
    }

    const keepBlocksSeen: boolean[] = [];
    const edit = (documentEdit: DocumentEdit) => ({
      append: documentEdit.find === undefined,
      workspaceId: "workspace-1",
      path: "notes/a.md",
      origin: agentOrigin,
      assertEditable: async () => undefined,
      change: async (state: Uint8Array, { keepBlocks }: { keepBlocks: boolean }) => {
        keepBlocksSeen.push(keepBlocks);
        return documentEditUpdate(state, documentEdit, { keepBlocks });
      },
    });
    const append = edit({ replacement: "After." });

    const opening = "Open 18 April.";
    const reschedule = edit({ find: "18 April", replacement: "16 April" });

    it.each([
      ["19 April", "not in the document"],
      ["18 May", "not in the document"],
      ["8 April", "not in the document"],
      ["18 or 19 April", "not in the document"],
      ["18 April or 18 April", "occurs 2 times"],
    ])(
      "keeps a concurrent correction to %s instead of saving a stale match",
      async (date, reason) => {
        const trace: string[] = [];
        const session = editableSession(trace, opening);
        const h = harness(session);
        await h.ipc.open(new FakeSender(7), openPayload);
        const computing = deferred<void>();
        const release = deferred<void>();
        const editing = h.ipc.editDocument({
          ...reschedule,
          change: async (state, options) => {
            computing.resolve();
            await release.promise;
            return reschedule.change(state, options);
          },
        });
        await computing.promise;
        const change = documentEditUpdate(
          Y.encodeStateAsUpdate(session.doc),
          { find: "18 April", replacement: date },
          { keepBlocks: true },
        );
        Y.applyUpdate(session.doc, change!);
        release.resolve();
        await expect(editing).rejects.toThrow(reason);
        expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(`Open ${date}.\n`);
        expect(trace).toEqual([]);
        expect(h.onAgentEditShown).not.toHaveBeenCalled();
        await h.ipc.shutdown();
      },
    );

    it.each(["16 April", "18 April 2032", ""])(
      "does not redirect an edit to %j to a newly matching end date",
      async (replacement) => {
        const before = "Start 18 April. End 20 April.";
        const corrected = "Start 19 April. End 18 April.";
        const trace: string[] = [];
        const session = editableSession(trace, before);
        const h = harness(session);
        await h.ipc.open(new FakeSender(7), openPayload);
        const proposed = edit({ find: "18 April", replacement });
        let first = true;
        const editing = h.ipc.editDocument({
          ...proposed,
          change: async (state, options) => {
            const projected = await proposed.change(state, options);
            if (first) {
              first = false;
              const typed = documentEditUpdate(
                state,
                { find: before, replacement: corrected },
                options,
              );
              Y.applyUpdate(session.doc, typed!);
            }
            return projected;
          },
        });
        await expect(editing).rejects.toThrow("different place");
        expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(corrected + "\n");
        expect(trace).toEqual([]);
        await h.ipc.shutdown();
      },
    );

    it("appends after someone finishes the last line during projection", async () => {
      const trace: string[] = [];
      const session = editableSession(trace, "Before.");
      const h = harness(session);
      await h.ipc.open(new FakeSender(7), openPayload);
      let projections = 0;
      const editing = h.ipc.editDocument({
        ...append,
        change: async (state, options) => {
          const projected = await append.change(state, options);
          if (++projections === 1) {
            const typed = documentEditUpdate(
              state,
              { find: "Before.", replacement: "Before. More" },
              options,
            );
            Y.applyUpdate(session.doc, typed!);
          }
          return projected;
        },
      });
      await expect(editing).resolves.toMatchObject({ changed: true });
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("Before. More\n\nAfter.\n");
      expect(trace).toEqual(["apply", "settle"]);
      await h.ipc.shutdown();
    });

    it("lets an agent edit after a replacement retires a queued keystroke", async () => {
      const session = editableSession([], opening);
      const sender = new FakeSender(7);
      const h = harness(session);
      await h.ipc.open(sender, openPayload);
      expect(sendEdit(h, sender, 1)).toMatchObject({ accepted: true });
      vi.mocked(session.applyLocalUpdate).mockImplementationOnce(() => {});
      expect(sendEdit(h, sender, 2, new Uint8Array([2]))).toMatchObject({ accepted: true });
      h.capturedOpen()?.onLineageReplaced?.(Y.encodeStateAsUpdate(session.doc), []);
      expect(
        h.ipc.acknowledgeLineageReplacement(sender, {
          sessionId: openPayload.sessionId,
          lineageGeneration: 2,
        }),
      ).toMatchObject({ accepted: true });
      await expect(h.ipc.editDocument(reschedule)).resolves.toMatchObject({ changed: true });
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("Open 16 April.\n");
      await h.ipc.shutdown();
    });

    it("starts with the correction already queued by the editor", async () => {
      const session = editableSession([], opening);
      const sender = new FakeSender(7);
      const h = harness(session);
      await h.ipc.open(sender, openPayload);
      const typed = documentEditUpdate(
        Y.encodeStateAsUpdate(session.doc),
        { find: "18", replacement: "19" },
        { keepBlocks: true },
      )!;
      let arm: (() => void) | undefined;
      vi.mocked(session.applyLocalUpdate).mockImplementationOnce((_, onArmed) => {
        arm = onArmed;
      });
      expect(sendEdit(h, sender, 1, new Uint8Array(typed))).toMatchObject({ accepted: true });
      vi.mocked(session.applyDecidedLocalUpdate).mockImplementationOnce(async (decide) => {
        Y.applyUpdate(session.doc, typed);
        arm?.();
        expect(decide(session.doc)).toBeNull();
        return false;
      });
      await expect(
        h.ipc.editDocument(edit({ find: "19 April", replacement: "20 April" })),
      ).resolves.toMatchObject({ changed: true });
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("Open 20 April.\n");
      await h.ipc.shutdown();
    });

    it.each([1, 2])(
      "rechecks the match once when unrelated typing arrives %i time(s)",
      async (changes) => {
        const trace: string[] = [];
        const session = editableSession(trace, opening);
        const h = harness(session);
        await h.ipc.open(new FakeSender(7), openPayload);
        let projections = 0;
        const editing = h.ipc.editDocument({
          ...reschedule,
          change: async (state, options) => {
            const projected = await reschedule.change(state, options);
            if (++projections <= changes) {
              const typed = documentEditUpdate(
                state,
                { replacement: `Note ${projections}.` },
                options,
              );
              Y.applyUpdate(session.doc, typed!);
            }
            return projected;
          },
        });
        if (changes === 1) {
          await expect(editing).resolves.toMatchObject({ changed: true });
          expect(trace).toEqual(["apply", "settle"]);
          expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(
            "Open 16 April.\n\nNote 1.\n",
          );
        } else {
          await expect(editing).rejects.toThrow("kept changing");
          expect(trace).toEqual([]);
          expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(
            "Open 18 April.\n\nNote 1.\n\nNote 2.\n",
          );
        }
        expect(projections).toBe(2);
        await h.ipc.shutdown();
      },
    );

    it("declines a stale edit while the editor's correction is still queued", async () => {
      const session = editableSession([], opening);
      const sender = new FakeSender(7);
      const h = harness(session);
      await h.ipc.open(sender, openPayload);
      const typed = documentEditUpdate(
        Y.encodeStateAsUpdate(session.doc),
        { find: "18", replacement: "19" },
        { keepBlocks: true },
      )!;
      vi.mocked(session.applyLocalUpdate).mockImplementationOnce(() => {});
      vi.mocked(session.applyDecidedLocalUpdate).mockImplementationOnce(async (decide) => {
        expect(sendEdit(h, sender, 1, new Uint8Array(typed))).toMatchObject({ accepted: true });
        expect(decide(session.doc)).toBeNull();
        Y.applyUpdate(session.doc, typed);
        return false;
      });
      await expect(h.ipc.editDocument(reschedule)).rejects.toThrow("not in the document");
      expect(session.settleNow).not.toHaveBeenCalled();
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("Open 19 April.\n");
      await h.ipc.shutdown();
    });

    it("reprojects after a definite capacity refusal even on the typing retry", async () => {
      const trace: string[] = [];
      const session = editableSession(trace, opening);
      const h = harness(session);
      await h.ipc.open(new FakeSender(7), openPayload);
      const apply = vi.mocked(session.applyDecidedLocalUpdate);
      apply
        .mockImplementationOnce(async (decide) => {
          const typed = documentEditUpdate(
            Y.encodeStateAsUpdate(session.doc),
            { replacement: "Note." },
            { keepBlocks: true },
          );
          Y.applyUpdate(session.doc, typed!);
          expect(decide(session.doc)).toBeNull();
          return false;
        })
        .mockImplementationOnce(async (decide) => {
          const before = Y.encodeStateAsUpdate(session.doc);
          Y.applyUpdate(session.doc, decide(session.doc)!);
          const restored = new Y.Doc();
          Y.applyUpdate(restored, before);
          Object.defineProperty(session, "doc", { value: restored });
          throw new DaemonRefusalError(
            { code: "LIMIT_EXCEEDED", message: "ydoc-author-capacity", retry: "no" },
            null,
          );
        })
        .mockImplementationOnce(async (decide) => {
          const update = decide(session.doc);
          if (!update) return false;
          Y.applyUpdate(session.doc, update);
          trace.push("apply");
          return true;
        });
      await expect(
        h.ipc.editDocument({ ...reschedule, allowLossySourceSha256: "a".repeat(64) }),
      ).resolves.toMatchObject({ changed: true });
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(
        "Open 16 April.\n\nNote.\n",
      );
      expect(trace).toEqual(["settle", "apply", "settle"]);
      await h.ipc.shutdown();
    });

    it("rechecks the match after settling an author capacity refusal", async () => {
      const session = editableSession([], opening);
      const h = harness(session);
      await h.ipc.open(new FakeSender(7), openPayload);
      vi.mocked(session.applyDecidedLocalUpdate).mockRejectedValueOnce(
        new DaemonRefusalError(
          { code: "LIMIT_EXCEEDED", message: "ydoc-author-capacity", retry: "no" },
          null,
        ),
      );
      vi.mocked(session.settleNow).mockImplementationOnce(async () => {
        const typed = documentEditUpdate(
          Y.encodeStateAsUpdate(session.doc),
          { find: "18", replacement: "19" },
          { keepBlocks: true },
        )!;
        Y.applyUpdate(session.doc, typed);
        return { materialized: true } as SettleResult;
      });
      await expect(
        h.ipc.editDocument({ ...reschedule, allowLossySourceSha256: "a".repeat(64) }),
      ).rejects.toThrow("not in the document");
      expect(session.settleNow).toHaveBeenCalledOnce();
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("Open 19 April.\n");
      await h.ipc.shutdown();
    });

    it("refuses a lossy note before it opens a session or changes the held one", async () => {
      const session = editableSession();
      const h = harness(session);
      const refusal = new Error(
        "dohc can't change notes/a.md without also changing parts it can't show.",
      );
      const refused = {
        ...append,
        assertEditable: vi.fn(async () => {
          throw refusal;
        }),
      };

      await expect(h.ipc.editDocument(refused)).rejects.toBe(refusal);
      expect(refused.assertEditable).toHaveBeenCalledWith("notes/a.md");
      expect(h.capture.openYDocSession).not.toHaveBeenCalled();

      await h.ipc.open(new FakeSender(7), openPayload);
      await expect(h.ipc.editDocument(refused)).rejects.toBe(refusal);
      expect(session.applyDecidedLocalUpdate).not.toHaveBeenCalled();
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe("# Plan\n\nBefore.\n");
    });

    it("applies the edit through the editor that holds the document and shows it there", async () => {
      const sender = new FakeSender(7);
      const session = editableSession();
      const h = harness(session);
      const opened = await h.ipc.open(sender, openPayload);
      const editor = new Y.Doc();
      Y.applyUpdate(editor, opened.initialUpdate!);
      keepBlocksSeen.length = 0;

      await expect(h.ipc.editDocument(append)).resolves.toEqual({
        path: "notes/a.md",
        changed: true,
        warning: DOCUMENT_EDIT_SHARED_WARNING,
      });

      expect(keepBlocksSeen).toEqual([true]);
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(
        "# Plan\n\nBefore.\n\nAfter.\n",
      );
      expect(session.applyDecidedLocalUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        undefined,
        { ...agentOrigin, idempotencyKey: expect.any(String) },
      );
      expect(session.settleNow).toHaveBeenCalledOnce();
      expect(h.capture.openYDocSession).toHaveBeenCalledOnce();
      const shown = sender.sent.filter(
        ({ channel }) => channel === CHANNELS.engineYDocRemoteUpdate,
      );
      expect(shown).toHaveLength(1);
      const payload = shown[0]!.payload as {
        sessionId: string;
        update: Uint8Array;
        lineageGeneration: number;
      };
      expect(payload).toMatchObject({ sessionId: openPayload.sessionId, lineageGeneration: 1 });
      Y.applyUpdate(editor, payload.update);
      expect(documentMarkdown(Y.encodeStateAsUpdate(editor))).toBe("# Plan\n\nBefore.\n\nAfter.\n");
      await h.ipc.shutdown();
    });

    it("says an agent's edit reached an open editor, and not a person's or an unopened page's", async () => {
      const h = harness(editableSession());
      await h.ipc.editDocument(append);
      expect(h.onAgentEditShown).not.toHaveBeenCalled();

      await h.ipc.open(new FakeSender(7), openPayload);
      await h.ipc.editDocument({
        ...edit({ replacement: "Mine." }),
        origin: { ...agentOrigin, attribution: { ...agentOrigin.attribution, actorKind: "human" } },
      });
      expect(h.onAgentEditShown).not.toHaveBeenCalled();

      await h.ipc.editDocument(edit({ replacement: "Agent's." }));
      expect(h.onAgentEditShown.mock.calls).toEqual([["workspace-1", "notes/a.md"]]);
      await h.ipc.shutdown();
    });

    it("applies nothing when the editor's session changes while the edit is computed", async () => {
      const trace: string[] = [];
      const h = harness(editableSession(trace));
      await h.ipc.open(new FakeSender(7), openPayload);
      const computing = deferred<void>();
      const release = deferred<void>();
      const editing = h.ipc.editDocument({
        ...append,
        change: async (state, options) => {
          computing.resolve();
          await release.promise;
          return documentEditUpdate(state, { replacement: "After." }, options);
        },
      });
      await computing.promise;
      h.capturedOpen()?.onLineageReplaced?.(Y.encodeStateAsUpdate(markdownToYDoc("Winner.")), []);
      release.resolve();
      await expect(editing).rejects.toThrow(
        "changed hands while dohc prepared the edit, and nothing changed",
      );
      expect(trace).not.toContain("apply");
      await h.ipc.shutdown();
    });

    it("does not append an accepted edit again when consent settlement holds", async () => {
      const session = editableSession();
      vi.mocked(session.settleNow).mockRejectedValueOnce(
        new DaemonRefusalError(
          {
            code: "CONFLICT",
            message: "markdown-write-held",
            retry: "no",
          },
          undefined,
        ),
      );
      const h = harness(session);
      await expect(
        h.ipc.editDocument({ ...append, allowLossySourceSha256: "a".repeat(64) }),
      ).rejects.toBeInstanceOf(LiveDocumentEditAppliedError);
      expect(session.applyDecidedLocalUpdate).toHaveBeenCalledOnce();
      expect(session.settleNow).toHaveBeenCalledOnce();
      expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toBe(
        "# Plan\n\nBefore.\n\nAfter.\n",
      );
    });

    it("reads a document in a received share, and still refuses to edit it", async () => {
      const root = mkdtempSync(join(tmpdir(), "dohc-received-share-"));
      mkdirSync(join(root, "shared-with-me", "trip"), { recursive: true });
      writeFileSync(join(root, "shared-with-me", "trip", "notes.md"), "# Notes\n");
      try {
        const h = harness(editableSession(), {
          rootPath: root,
          resolveDocumentPath: (workspace, path, access) =>
            resolveWorkspaceDocument(workspace.rootPath, path, access),
        });
        const path = "shared-with-me/trip/notes.md";
        await expect(h.ipc.readDocument({ workspaceId: "workspace-1", path })).resolves.toEqual({
          path,
          state: null,
        });
        await expect(h.ipc.editDocument({ ...append, path })).rejects.toThrow(
          `Invalid asset path (reserved): ${path}`,
        );
        expect(h.capture.openYDocSession).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("refuses a document read whose link resolves to a secret file", async () => {
      const h = harness(editableSession(), {
        resolveDocumentPath: async (_workspace, path) =>
          path === "notes/a.md" ? ".env.md" : ".env.excalidraw",
      });
      await expect(
        h.ipc.readDocument({ workspaceId: "workspace-1", path: "notes/a.md" }),
      ).rejects.toThrow("This file is protected");
      await expect(
        h.ipc.readDocument({ workspaceId: "workspace-1", path: "plan.excalidraw", kind: "scene" }),
      ).rejects.toThrow("This file is protected");
    });

    it("refuses a document or drawing edit whose link resolves to a secret file", async () => {
      const root = mkdtempSync(join(tmpdir(), "dohc-secret-link-"));
      writeFileSync(join(root, ".env.md"), "TOKEN=1\n");
      writeFileSync(join(root, ".env.excalidraw"), '{"type":"excalidraw","elements":[]}');
      symlinkSync(join(root, ".env.md"), join(root, "notes.md"));
      symlinkSync(join(root, ".env.excalidraw"), join(root, "plan.excalidraw"));
      writeFileSync(join(root, ".env"), "TOKEN=1\n");
      symlinkSync(join(root, ".env"), join(root, "keys.md"));
      try {
        const h = harness(editableSession(), {
          rootPath: root,
          resolveDocumentPath: (workspace, path, access) =>
            resolveWorkspaceDocument(workspace.rootPath, path, access),
        });
        const apply = vi.fn();
        const refusal = new Error(SECRET_READ_DENIED_REASON);
        await expect(h.ipc.editDocument({ ...append, path: "notes.md" })).rejects.toThrow(refusal);
        await expect(h.ipc.editDocument({ ...append, path: "keys.md" })).rejects.toThrow(refusal);
        await expect(
          h.ipc.editLiveDocument(
            {
              workspaceId: "workspace-1",
              path: "plan.excalidraw",
              kind: "scene",
            },
            apply,
          ),
        ).rejects.toThrow(refusal);
        expect(apply).not.toHaveBeenCalled();
        expect(h.capture.openYDocSession).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("a window left from before Forget", () => {
  function forgottenAndReopened() {
    const workspace: RegistryEntry = {
      workspaceId: openPayload.workspaceId,
      rootPath: "C:/workspace",
      kind: "personal",
      mode: "local-first",
    };
    const ranUnder: symbol[] = [];
    const { authorities, register, forget, sessions, isRegistered } =
      forgettableWorkspace<EngineYDocIpcSender>(workspace, async (id): Promise<void> => {
        await ipc.retireAuthority(id);
      });
    // Wired as main.ts wires createEngineYDocSessionIpc.
    const ipc = createEngineYDocSessionIpc({
      localPersonId: () => "person-local",
      sessionFor: (sender) => sessions.current(sender),
      authorities,
      acquireWorkspace: (workspaceId) => {
        const lease = authorities.acquire(workspaceId);
        return {
          workspace: {
            workspaceId,
            rootPath: lease.binding.canonicalRootPath,
            attachmentId: lease.binding.attachmentId,
          },
          assertCurrent: () => lease.assertCurrent(),
          release: () => lease.release(),
        };
      },
      captureFor: (current) => ({
        openYDocSession: async (input) => {
          ranUnder.push(current.attachmentId);
          return providerSession({ path: input.path });
        },
      }),
      ensureCaptureFor: async () => undefined,
      isSharedView: () => false,
      resolveDocumentPath: async (_workspace, path) => path,
      onError: () => undefined,
    });
    const oldWindow = new FakeSender(1);
    const newWindow = new FakeSender(2);
    return {
      ipc,
      ranUnder,
      oldWindow,
      newWindow,
      shows: (sender: EngineYDocIpcSender) =>
        windowShowsWorkspace(sessions.current(sender), workspace.workspaceId, authorities),
      async start() {
        const before = register();
        await sessions.open(oldWindow, before, "document-old");
        return before;
      },
      async forgetAndReopen() {
        await forget();
        expect(isRegistered()).toBe(false);
        const after = register();
        await sessions.open(newWindow, after, "document-new");
        return after;
      },
    };
  }

  it("can't open a live document of the reopened workspace", async () => {
    const r = forgottenAndReopened();
    const before = await r.start();
    expect(
      (await r.ipc.open(r.oldWindow, { ...openPayload, sessionId: "old-before" })).available,
    ).toBe(true);
    expect(r.ranUnder).toEqual([before.attachmentId]);

    const after = await r.forgetAndReopen();
    const label = (id: symbol) =>
      id === before.attachmentId
        ? "before Forget"
        : id === after.attachmentId
          ? "after Open folder"
          : "unknown";
    expect(r.shows(r.oldWindow)).toBe(false);
    expect(r.shows(r.newWindow)).toBe(true);
    r.ranUnder.length = 0;

    expect(
      (await r.ipc.open(r.newWindow, { ...openPayload, sessionId: "new", path: "notes/b.md" }))
        .available,
    ).toBe(true);
    expect(r.ranUnder.map(label)).toEqual(["after Open folder"]);
    r.ranUnder.length = 0;

    const opened = await r.ipc.open(r.oldWindow, { ...openPayload, sessionId: "old-after" });
    expect({ opened, ranUnder: r.ranUnder.map(label) }).toEqual({
      opened: { available: false, documentUnavailable: true },
      ranUnder: [],
    });
    await r.ipc.shutdown();
  });
});

it("saves a sketch in this home later than a note, and keeps a paused note's delay", async () => {
  const binding = { objectId: "object-1", lineageClaimId: "claim-1" };
  const timing = async (
    contentKind: "scene" | "richdoc",
    { paused = false, shared = false }: { paused?: boolean; shared?: boolean } = {},
  ) => {
    const path = contentKind === "scene" ? "notes/a.excalidraw" : "notes/a.md";
    const session = Object.assign(providerSession({ contentKind, path, ...binding }), {
      liveWritable: () => true,
    });
    const h = harness(session, {
      livePaused: () => paused,
      sharedCaptureFor: async () => ({ openYDocSession: async () => session }),
    });
    h.setReadOnly(shared);
    const sender = new FakeSender(7);
    expect((await h.ipc.open(sender, { ...openPayload, path })).available).toBe(true);
    sendEdit(h, sender, 1, new Uint8Array([0, 0]));
    const timing = vi.mocked(session.applyLocalUpdate).mock.calls[0]![2]!.settleTiming;
    await h.ipc.shutdown();
    return [timing?.delayMs, timing?.retryFloorMs, timing?.maxWaitMs];
  };
  expect(await timing("scene")).toEqual([10_000, undefined, 60_000]);
  expect(await timing("scene", { paused: true })).toEqual([10_000, 2_000, 60_000]);
  expect(await timing("richdoc")).toEqual([undefined, undefined, undefined]);
  expect(await timing("richdoc", { paused: true })).toEqual([2_000, 2_000, undefined]);
  expect(await timing("richdoc", { shared: true })).toEqual([undefined, undefined, undefined]);
});

describe("isCleanWindowSession", () => {
  it("returns true only for a clean unshared session owned by the asking window, and false while unsaved edits or errors exist", async () => {
    const h = harness();
    const sender = new FakeSender(11);
    const otherSender = new FakeSender(12);
    const opened = await h.ipc.open(sender, openPayload);
    expect(opened.available).toBe(true);

    // Clean newly-opened session owned by sender.
    expect(h.ipc.isCleanWindowSession(sender, AUTHORITY_ID, "notes/a.md")).toBe(true);
    // Different window does not own it.
    expect(h.ipc.isCleanWindowSession(otherSender, AUTHORITY_ID, "notes/a.md")).toBe(false);

    // Once a local edit arrives, the session is immediately dirty until settled.
    const updateDoc = new Y.Doc();
    updateDoc.getText("plainText").insert(0, "edit");
    await h.ipc.applyUpdate(sender, {
      sessionId: openPayload.sessionId,
      seq: 1,
      requestId: "11111111-1111-4111-8111-111111111111",
      update: Y.encodeStateAsUpdate(updateDoc),
      lineageGeneration: (opened.available ? opened.lineageGeneration : undefined) ?? 1,
    });
    expect(h.ipc.isCleanWindowSession(sender, AUTHORITY_ID, "notes/a.md")).toBe(false);

    // Settling cleanly restores clean state.
    h.capturedOpen()?.onSaveState?.("settling", 1, "start");
    expect(h.ipc.isCleanWindowSession(sender, AUTHORITY_ID, "notes/a.md")).toBe(false);
    h.capturedOpen()?.onSaveState?.("saved", 1, "outcome");
    expect(h.ipc.isCleanWindowSession(sender, AUTHORITY_ID, "notes/a.md")).toBe(true);

    // Save error marks session unclean.
    h.capturedOpen()?.onSaveState?.("error", 2, "outcome");
    expect(h.ipc.isCleanWindowSession(sender, AUTHORITY_ID, "notes/a.md")).toBe(false);

    // The window hears whether the save was refused or got no answer.
    const failed = (name: string, message: string) => {
      const failure = Object.assign(new Error(message), { name });
      const no = undefined;
      h.capturedOpen()?.onSaveState?.("error", 2, "outcome", no, no, failure);
      return EngineYDocSaveStateEvent.parse(sender.sent.at(-1)?.payload).saveFailure?.unanswered;
    };
    expect(failed("EngineRequestDeadlineError", "No answer in time.")).toBe(true);
    expect(failed("Error", "no space left on device")).toBeUndefined();

    await h.ipc.shutdown();
  });
});
