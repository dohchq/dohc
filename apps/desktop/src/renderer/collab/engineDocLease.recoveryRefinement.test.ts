// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { retainObservedEngineDocLease } from "./engineDocLeaseTestHarness";

// A recovery draft is written twice: a lossless snapshot synchronously at the
// failure, then faithful Markdown once the lazy projection answers. The second
// half runs off a serial queue, so a newer snapshot can be captured while an
// earlier projection is still pending. This file pins what happens then.
//
// The projection is mocked twice over: the import is gated, so every snapshot
// in a burst is captured before any refinement can run, and each PROJECTION
// call is countable, so one of them can fail while the others succeed. Both
// levers need a module this file has never resolved — hence its own file.
let projectionCalls = 0;
let failProjectionCall: number | null = null;
let projectionGate: { promise: Promise<void>; release: () => void } | null = null;
vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  if (projectionGate) await projectionGate.promise;
  const original = await importOriginal<typeof import("@dohc/ydoc-projection")>();
  return {
    ...original,
    yDocToArtifactMarkdown: (doc: Y.Doc) => {
      projectionCalls += 1;
      if (projectionCalls === failProjectionCall) {
        throw new Error("projection failed");
      }
      return original.yDocToArtifactMarkdown(doc);
    },
  };
});

function armProjectionGate(): () => void {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  projectionGate = { promise, release };
  return () => {
    projectionGate = null;
    release();
  };
}

// Main answers "not accepted", which is TERMINAL: the document stays editable
// while nothing can reach the engine, and every later edit re-captures the
// whole document state through the same recovery path.
function refusingBridge(initialUpdate: Uint8Array) {
  return {
    platform: "linux" as const,
    async openEngineYDocSession(payload: { sessionId: string }) {
      return {
        available: true,
        initialUpdate,
        lineageGeneration: 1,
      };
    },
    async applyEngineYDocUpdate() {
      return { accepted: false as const, reason: "test-refusal" };
    },
    onEngineYDocRemoteUpdate: () => () => undefined,
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: () => () => undefined,
    onEngineYDocSaveState: () => () => undefined,
    async closeEngineYDocSession() {
      return undefined;
    },
  };
}

function block(type: string, attributes: Record<string, unknown> = {}): Y.XmlElement {
  const boundary = new Y.XmlElement(BLOCK_ELEMENT);
  for (const [key, value] of Object.entries({ type, path: [], ...attributes }))
    boundary.setAttribute(key, value as string);
  return boundary;
}

function richInitialUpdate(): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  sequence.insertEmbed(0, block("heading", { level: 1 }), {});
  sequence.insert(1, "My Heading", {});
  return Y.encodeStateAsUpdate(doc);
}

let appendedBlocks = 0;

function appendBlock(doc: Y.Doc) {
  appendedBlocks += 1;
  const label = `edit-${appendedBlocks}`;
  doc.transact(() => {
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    sequence.insertEmbed(sequence.length, block("paragraph"), {});
    sequence.insert(sequence.length, label, {});
  });
}

let observer: ReturnType<typeof retainObservedEngineDocLease> | null = null;

function retainDocument() {
  const retained = retainObservedEngineDocLease({
    workspaceId: "ws-1",
    path: "notes/rich.md",
    enabled: true,
  });
  observer = retained;
  return retained;
}

beforeEach(() => {
  observer = null;
  projectionCalls = 0;
  failProjectionCall = null;
  projectionGate = null;
  appendedBlocks = 0;
  resetOrphanedDrafts();
});

afterEach(async () => {
  projectionGate?.release();
  cleanup();
  observer?.release();
  await disposeEngineDocLeasesForTests();
  await observer?.lease.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOrphanedDrafts();
  projectionGate = null;
  failProjectionCall = null;
});

it("refines the newest refused snapshot, not the one each edit queued", async () => {
  vi.stubGlobal("dohcDesktop", refusingBridge(richInitialUpdate()));
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  // Held for the whole burst, so both edits are captured before any
  // refinement runs — the order this defect needs, and the order a user
  // typing through a refused session produces.
  const release = armProjectionGate();

  const drafts = renderHook(() => useOrphanedDrafts("ws-1", "notes/rich.md"));
  const retained = retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));

  act(() => {
    appendBlock(retained.boundDoc());
  });
  await waitFor(() => expect(drafts.result.current.length).toBe(1));
  act(() => {
    appendBlock(retained.boundDoc());
  });
  await waitFor(() => expect(drafts.result.current.at(-1)?.text).toContain("edit-2"));

  failProjectionCall = 2;
  release();
  await waitFor(() =>
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("could not refine the recovery draft"),
      expect.any(Error),
    ),
  );

  expect(
    drafts.result.current.at(-1)?.text,
    "project the bytes each refinement was queued with instead of the newest ones — the first edit's Markdown lands last, and the second edit is gone from the only copy of it that exists.",
  ).toContain("edit-1");
  expect(drafts.result.current.at(-1)?.text).toContain("edit-2");
  expect(drafts.result.current.length).toBe(1);
  consoleError.mockRestore();
});
