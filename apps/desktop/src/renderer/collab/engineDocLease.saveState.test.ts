// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import { deferred } from "../../testing/deferred";
import { bytesToBase64 } from "../base64";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { loadStoredDrafts } from "../orphanedDraftStorage";
import {
  disposeEngineDocLeasesForTests,
  saveWaitingEngineDocs,
  withClosedCleanEngineDocSessions,
} from "./engineDocLease";
import { retainObservedEngineDocLease } from "./engineDocLeaseTestHarness";
import { harnessBridge } from "./engineDocSaveStateTestHarness";
import {
  REPLACED_DOCUMENT_SAVED,
  REPLACED_DOCUMENT_UNSAVED,
  useDocumentSaveNotices,
  type DocumentSaveFailure,
} from "../shell/useDocumentSaveNotices";

const projectionGate = vi.hoisted(() => ({
  pending: null as Promise<void> | null,
  completed: 0,
}));

vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/ydoc-projection")>();
  return {
    ...actual,
    yDocToArtifactMarkdown(doc: Y.Doc) {
      const markdown = actual.yDocToArtifactMarkdown(doc);
      return (
        projectionGate.pending?.then(() => {
          projectionGate.completed += 1;
          return `${markdown} [projected]`;
        }) ?? markdown
      );
    },
  };
});

// Only main's real settle outcomes drive the engine editor's save indicator.
// A timer would read "Saved" over a zero-byte .md. These tests own that
// contract: no timer may resurrect "saved", a failure must show, and a settle
// that predates the newest keystroke must not claim to cover it.

let harness: ReturnType<typeof harnessBridge>;
let retained: ReturnType<typeof retainObservedEngineDocLease>;
let documentKind: "richdoc" | "scene";
let sceneVersion = 1;

function observeDrafts(path: string) {
  return renderHook(() => useOrphanedDrafts("ws-1", path));
}

let drafts: ReturnType<typeof observeDrafts>;

function retainDocument(path = "notes/big.md", kind: "richdoc" | "scene" = "richdoc") {
  documentKind = kind;
  sceneVersion = 1;
  drafts = observeDrafts(path);
  retained = retainObservedEngineDocLease({
    workspaceId: "ws-1",
    path,
    kind,
    enabled: true,
  });
}

function editDocument() {
  const doc = retained.boundDoc();
  if (documentKind === "scene") {
    sceneVersion += 1;
    insertElementRevision(doc, {
      id: "recovered-shape",
      type: "rectangle",
      version: sceneVersion,
      versionNonce: sceneVersion,
      isDeleted: false,
      index: "a0",
      x: (sceneVersion - 1) * 10,
    });
    return;
  }
  const text = doc.getText("plainText");
  text.insert(text.length, "!");
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  harness = harnessBridge();
  vi.stubGlobal("dohcDesktop", harness.api);
  resetOrphanedDrafts();
  projectionGate.pending = null;
  projectionGate.completed = 0;
});

afterEach(async () => {
  cleanup();
  retained?.release();
  await disposeEngineDocLeasesForTests();
  await retained?.lease.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetOrphanedDrafts();
  projectionGate.pending = null;
  projectionGate.completed = 0;
});

async function retainBound() {
  retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
}

async function flushLocalBatch(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(32);
  });
}

function observeReplacementNotices() {
  const report = vi.fn<(failure: DocumentSaveFailure) => void>();
  const clear = vi.fn<(identity: string) => void>();
  renderHook(() =>
    useDocumentSaveNotices({ workspaceId: "ws-1", report, clear, open: () => undefined }),
  );
  return {
    reports: () =>
      report.mock.calls
        .map(([notice]) => notice)
        .filter((notice) => notice.identity === "document-replacement:ws-1:notes/big.md"),
  };
}

function refuseDraftStorage() {
  harness.drafts.fail(new Error("No space left on device"));
}

const storedDraftTexts = () =>
  loadStoredDrafts(Date.now(), { bindHandles: false }).map((draft) => draft.text);

it("keeps the retired editor frozen while storage refuses its edits, and Try again installs the same winner once", async () => {
  const notices = observeReplacementNotices();
  await retainBound();
  const losingDoc = retained.boundDoc();
  act(() => editDocument());
  await flushLocalBatch();
  refuseDraftStorage();
  harness.emitLineageReplacement("winner");
  await waitFor(() => expect(retained.snapshot.readOnlyTransition?.cause).toBe("lineage-failure"));

  expect(harness.acknowledgedGenerations).toEqual([]);
  expect(retained.boundDoc()).toBe(losingDoc);
  const failure = notices.reports().at(-1)!;
  expect(failure).toMatchObject({ title: "notes/big.md", message: REPLACED_DOCUMENT_UNSAVED });
  act(() => editDocument());
  await flushLocalBatch();
  expect(harness.applied).toHaveLength(1);
  await waitFor(() => expect(drafts.result.current.map((draft) => draft.text)).toEqual(["seed!!"]));
  expect(storedDraftTexts()).toEqual([]);

  harness.drafts.fail(null);
  act(() => failure.retry!());
  await waitFor(() => expect(retained.boundDoc().getText("plainText").toString()).toBe("winner"));
  expect(harness.acknowledgedGenerations).toEqual([2]);
  expect(retained.snapshot.readOnlyTransition).toBeNull();
  expect(storedDraftTexts()).toEqual(["seed!!"]);
  expect(drafts.result.current).toHaveLength(1);
  expect(notices.reports().at(-1)).toMatchObject({
    tone: "success",
    message: REPLACED_DOCUMENT_SAVED,
  });

  act(() => failure.retry!());
  await act(async () => {
    await Promise.resolve();
  });
  expect(harness.acknowledgedGenerations).toEqual([2]);
  act(() => editDocument());
  await flushLocalBatch();
  expect(harness.applied).toHaveLength(2);
});

it("saves a waiting sketch before a restore, and calls it slow only once its wait is over", async () => {
  harness = harnessBridge("scene");
  const retryEngineYDocSave = vi.fn(async () => {
    harness.emit("saved", harness.applied.at(-1)!.seq);
    return "settled";
  });
  vi.stubGlobal("dohcDesktop", { ...harness.api, retryEngineYDocSave });
  retainDocument("board.excalidraw", "scene");
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
  const restore = vi.fn(async () => {
    expect(harness.closed).toHaveLength(1);
  });

  act(() => editDocument());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(12_000);
  });
  expect(retained.snapshot).toMatchObject({ saveState: { kind: "saving" }, saveSlow: false });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(retained.snapshot.saveSlow).toBe(true);

  act(() => editDocument());
  await saveWaitingEngineDocs("ws-1", ["other.excalidraw"]);
  expect(retryEngineYDocSave).not.toHaveBeenCalled();
  await act(() => withClosedCleanEngineDocSessions("ws-1", ["board.excalidraw"], restore));
  expect(retryEngineYDocSave).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-1",
    path: "board.excalidraw",
  });
  expect(harness.applied).toHaveLength(2);
  expect(restore).toHaveBeenCalledOnce();

  // Nothing waits, so the next one asks for no save.
  await saveWaitingEngineDocs("ws-1");
  expect(retryEngineYDocSave).toHaveBeenCalledOnce();
});

it("does not report Saved while an earlier delivery is still unanswered", async () => {
  await retainBound();
  const rejectFirst = harness.deferNextApplyFailure();
  try {
    act(() => {
      editDocument();
    });
    await flushLocalBatch();
    expect(harness.applyAttempts).toHaveLength(1);

    act(() => {
      editDocument();
    });
    await flushLocalBatch();

    harness.emit("saved", 2);
    expect(retained.snapshot.saveState.kind).toBe("saving");

    rejectFirst();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await waitFor(() => expect(harness.applied.at(-1)?.seq).toBe(2));
    expect(harness.mainText()).toBe("seed!!");
    await waitFor(() => expect(retained.snapshot.saveState.kind).toBe("saved-here"));
  } finally {
    rejectFirst();
  }
});

it("waits for the read-only close before releasing the document for another open", async () => {
  const closing = deferred<undefined>();
  const close = vi.spyOn(harness.api, "closeEngineYDocSession").mockReturnValue(closing.promise);
  await retainBound();
  harness.emit("read-only", 0);
  const closed = vi.fn();
  void retained.lease.dispose();
  const barrier = retained.lease.whenClosed().then(closed);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
  } finally {
    closing.resolve(undefined);
    await barrier;
  }
  expect(closed).toHaveBeenCalledOnce();
});

it("sets aside only the late edit after a clean deletion and publishes its draft ID", async () => {
  await retainBound();
  harness.emit("saved", 0);
  harness.emit("deleted", 0);
  await flushLocalBatch();
  expect(retained.snapshot.deletion?.draftId).toBeNull();
  expect(drafts.result.current).toHaveLength(0);

  act(() => editDocument());
  await waitFor(() => expect(retained.snapshot.deletion?.draftId).toEqual(expect.any(Number)));
  expect(drafts.result.current).toMatchObject([
    { id: retained.snapshot.deletion?.draftId, text: "seed!" },
  ]);
  expect(harness.mainText()).toBe("seed");
});

it("keeps edits made before the clean read-only render commits", async () => {
  const open = harness.api.openEngineYDocSession;
  harness.api.openEngineYDocSession = async (input) => ({
    ...(await open(input)),
    objectId: "doc-1",
  });
  await retainBound();
  harness.emit("saved-to-host", 0);
  harness.emit("read-only", 0);
  let releaseProjection!: () => void;
  projectionGate.pending = new Promise<void>((resolve) => {
    releaseProjection = resolve;
  });
  try {
    act(() => editDocument());
    const stored = loadStoredDrafts(Date.now()).at(-1);
    expect(stored?.text).toBe("seed!");
    expect(retained.snapshot.readOnlyTransition?.draftId).toBe(stored?.id);
    expect(stored?.recovery).toEqual({
      objectId: "doc-1",
      updateBase64: bytesToBase64(Y.encodeStateAsUpdate(retained.boundDoc())),
    });
    expect(projectionGate.completed).toBe(0);
  } finally {
    releaseProjection();
    projectionGate.pending = null;
  }

  await waitFor(() => expect(drafts.result.current.at(-1)?.text).toBe("seed!"));
  expect(harness.mainText()).toBe("seed");
  expect(drafts.result.current).toHaveLength(1);
});
