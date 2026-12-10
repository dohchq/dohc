// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { loadStoredDrafts } from "../orphanedDraftStorage";
import { disposeEngineDocLeasesForTests, withClosedEngineDocSession } from "./engineDocLease";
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
  held: null as Array<{ markdown: string; release: () => void }> | null,
}));

vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/ydoc-projection")>();
  return {
    ...actual,
    yDocToArtifactMarkdown(doc: Y.Doc) {
      const markdown = actual.yDocToArtifactMarkdown(doc);
      const held = projectionGate.held;
      if (held) {
        return new Promise<void>((release) => held.push({ markdown, release })).then(() => {
          projectionGate.completed += 1;
          return `${markdown} [projected]`;
        });
      }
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

function boundOutcome() {
  const outcome = retained.snapshot.outcome;
  if (outcome?.kind !== "bound") throw new Error("Expected a bound lease");
  return outcome;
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
  projectionGate.held = null;
});

it.each([false, true])(
  "flushes and closes Stop's draft before the request, then reopens it (waiting=%s)",
  async (waiting) => {
    retainDocument();
    await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
    const previous = harness.sessionId()!;
    act(() => editDocument());
    const work = vi.fn(async () => {
      expect(harness.mainText()).toBe("seed!");
      expect(harness.closed).toContain(previous);
      expect(retained.snapshot.outcome).toBeNull();
      if (waiting) throw new Error("Stop live editing is waiting. You can keep editing.");
    });
    await act(async () => {
      const stop = withClosedEngineDocSession("ws-1", { path: "notes/big.md" }, work);
      if (waiting) await expect(stop).rejects.toThrow("waiting");
      else await stop;
    });
    await waitFor(() => expect(harness.openCount()).toBe(2));
    expect(harness.sessionId()).not.toBe(previous);
    expect(work).toHaveBeenCalledTimes(1);
    expect(retained.boundDoc().getText("plainText").toString()).toBe("seed!");
    act(() => editDocument());
    await boundOutcome().flushPendingLocalUpdates();
    expect(harness.mainText()).toBe("seed!!");
  },
);

afterEach(async () => {
  const held = projectionGate.held;
  projectionGate.held = null;
  for (const projection of held ?? []) projection.release();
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
    report,
    clear,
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

it("keeps edits made before the clean read-only render commits", async () => {
  await retainBound();
  harness.emit("saved-to-host", 0);
  harness.emit("read-only", 0);
  let releaseProjection!: () => void;
  projectionGate.pending = new Promise<void>((resolve) => {
    releaseProjection = resolve;
  });
  try {
    act(() => editDocument());
    expect(loadStoredDrafts(Date.now()).at(-1)?.text).toBe("seed!");
    expect(projectionGate.completed).toBe(0);
  } finally {
    releaseProjection();
    projectionGate.pending = null;
  }

  await waitFor(() => expect(drafts.result.current.at(-1)?.text).toBe("seed!"));
  expect(harness.mainText()).toBe("seed");
  expect(drafts.result.current).toHaveLength(1);
});
