// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import { ENGINE_YDOC_UPDATE_MAX_BYTES } from "../../ipc/channels";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { useEngineDoc } from "./useEngineDoc";
import { useAuthorCapacityNotice } from "./useAuthorCapacityNotice";
import { harnessBridge } from "./engineDocSaveStateTestHarness";

vi.mock("../../ipc/channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../ipc/channels")>()),
  ENGINE_YDOC_UPDATE_MAX_BYTES: 4 * 1024,
}));

let projectionFails = false;
vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/ydoc-projection")>();
  return {
    ...actual,
    yDocToMarkdown: (doc: Y.Doc) => {
      if (projectionFails) throw new Error("projection failed");
      return actual.yDocToMarkdown(doc);
    },
    yDocToArtifactMarkdown: (doc: Y.Doc) => {
      if (projectionFails) throw new Error("projection failed");
      return actual.yDocToArtifactMarkdown(doc);
    },
  };
});

let lastBoundDoc: Y.Doc | null = null;

function Harness(props: {
  workspaceId: string;
  path: string;
  enabled?: boolean;
  kind?: "richdoc" | "scene";
  compactDraft?: boolean;
  reportError?: Parameters<typeof useAuthorCapacityNotice>[0]["reportError"];
}) {
  const sceneVersion = useRef(1);
  const [retryKey, setRetryKey] = useState(0);
  const [hydratedAssets, setHydratedAssets] = useState("none");
  const engine = useEngineDoc({
    workspaceId: props.workspaceId,
    path: props.path,
    enabled: props.enabled ?? true,
    kind: props.kind,
    retryKey,
  });
  useAuthorCapacityNotice({
    workspaceId: props.workspaceId,
    path: props.path,
    authorCapacity: engine.authorCapacity,
    saveState: engine.saveState,
    reportError: props.reportError,
    retry: () => setRetryKey((n) => n + 1),
  });
  if (engine.doc !== null) lastBoundDoc = engine.doc;
  const drafts = useOrphanedDrafts(props.workspaceId, props.path);
  return (
    <div>
      <span data-testid="state">{engine.goneCause ?? engine.saveState.kind}</span>
      <span data-testid="save-error">{engine.saveError ?? "none"}</span>
      <span data-testid="available">{String(engine.available)}</span>
      <span data-testid="engine-may-edit">{String(engine.engineMayEdit)}</span>
      <span data-testid="read-only-reason">{engine.readOnlyReason ?? "none"}</span>
      <span data-testid="engine-may-hold-document">{String(engine.engineMayHoldDocument)}</span>
      <span data-testid="deleted">{String(engine.deletedWhileEditing)}</span>
      <span data-testid="read-only-transition">{String(engine.readOnlyWhileEditing)}</span>
      <span data-testid="read-only-cause">{engine.readOnlyCause ?? "none"}</span>
      <span data-testid="permanent-failure-transition">
        {String(engine.permanentFailureWhileEditing)}
      </span>
      <span data-testid="draft">
        {props.compactDraft
          ? drafts.at(-1)
            ? "present"
            : "none"
          : (drafts.at(-1)?.text ?? "none")}
      </span>
      <span data-testid="draft-size">{String(drafts.at(-1)?.text.length ?? 0)}</span>
      <span data-testid="draft-count">{drafts.length}</span>
      <span data-testid="asset-recovery">
        {engine.recoveryAssets
          ? `${engine.recoveryAssets.state}:${engine.recoveryAssets.count}`
          : "none"}
      </span>
      <span data-testid="artifact-asset-ids">
        {engine.artifactAssets.map((asset) => asset.id).join(",") || "none"}
      </span>
      <span data-testid="hydrated-assets">{hydratedAssets}</span>
      <span data-testid="text">{engine.doc?.getText("plainText").toString() ?? "none"}</span>
      <button
        type="button"
        data-testid="hydrate-assets"
        onClick={() => {
          void Promise.all(
            engine.artifactAssets.map((asset) => engine.readArtifactAsset(asset)),
          ).then((loaded) =>
            setHydratedAssets(loaded.map(({ descriptor }) => descriptor.id).join(",")),
          );
        }}
      >
        hydrate assets
      </button>
      <span data-testid="removal-operation">{engine.removalInProgress?.operation ?? "none"}</span>
      <span data-testid="removal-message">{engine.removalInProgress?.message ?? "none"}</span>
      <button
        type="button"
        data-testid="type"
        onClick={() => {
          if (props.kind === "scene" && engine.doc) {
            sceneVersion.current += 1;
            insertElementRevision(engine.doc, {
              id: "recovered-shape",
              type: "rectangle",
              version: sceneVersion.current,
              versionNonce: sceneVersion.current,
              isDeleted: false,
              index: "a0",
              x: (sceneVersion.current - 1) * 10,
            });
            return;
          }
          const text = engine.doc?.getText("plainText");
          text?.insert(text.length, "!");
        }}
      >
        type
      </button>
      <button type="button" data-testid="retry" onClick={() => setRetryKey((n) => n + 1)}>
        retry
      </button>
      <button
        type="button"
        data-testid="type-oversized"
        onClick={() => {
          if (props.kind === "scene" && engine.doc) {
            insertElementRevision(engine.doc, {
              id: "oversized-shape",
              type: "rectangle",
              version: 1,
              versionNonce: 1,
              isDeleted: false,
              index: "a1",
              customData: {
                payload: "x".repeat(ENGINE_YDOC_UPDATE_MAX_BYTES + 1),
              },
            });
            return;
          }
          engine.doc?.getText("plainText").insert(0, "x".repeat(ENGINE_YDOC_UPDATE_MAX_BYTES + 1));
        }}
      >
        type oversized
      </button>
    </div>
  );
}

let harness: ReturnType<typeof harnessBridge>;
let releaseDeferredDelivery: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  harness = harnessBridge();
  vi.stubGlobal("dohcDesktop", harness.api);
  resetOrphanedDrafts();
  lastBoundDoc = null;
  projectionFails = false;
});

afterEach(async () => {
  // Teardown waits for every acknowledgement, including one a failed test
  // left in flight.
  releaseDeferredDelivery?.();
  releaseDeferredDelivery = null;
  cleanup();
  await disposeEngineDocLeasesForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetOrphanedDrafts();
});

async function flushLocalBatch(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(32);
  });
}

it("reports host acceptance only for the current local edit", async () => {
  render(<Harness workspaceId="ws-1" path="notes/a.md" />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  act(() => screen.getByTestId("type").click());
  await waitFor(() => expect(harness.applyAttempts).toHaveLength(1));
  act(() => harness.emitNow("saved-to-host", 1));
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("saved-to-host"));
  act(() => screen.getByTestId("type").click());
  await waitFor(() => expect(harness.applyAttempts).toHaveLength(2));
  act(() => harness.emitNow("pending-share", 2));
  act(() => harness.emitNow("saved-to-host", 1));
  expect(screen.getByTestId("state").textContent).toBe("pending-share");
  act(() => harness.emitNow("saved-to-host", 2));
  expect(screen.getByTestId("state").textContent).toBe("saved-to-host");
});

it("sets aside a refused scene, freezes writes, and releases the session", async () => {
  harness = harnessBridge("scene");
  vi.stubGlobal("dohcDesktop", harness.api);
  render(<Harness workspaceId="ws-1" path="drawing.excalidraw" kind="scene" />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));

  act(() => screen.getByTestId("type").click());
  await flushLocalBatch();
  expect(harness.applyAttempts.map(({ seq }) => seq)).toEqual([1]);

  // Main acknowledged sequence 1 as an inert no-op after the workspace
  // became shared read-only. One last editor callback can run before React
  // commits view mode; the synchronous refusal must stop it at the transport.
  act(() => {
    harness.emitNow("read-only", 1);
    screen.getByTestId("type").click();
  });
  await flushLocalBatch();

  expect(screen.getByTestId("state").textContent).toBe("unknown");
  expect(screen.getByTestId("read-only-transition").textContent).toBe("true");
  expect(screen.getByTestId("read-only-reason").textContent).toBe("read-only-transition");
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("false");
  expect(harness.applyAttempts.map(({ seq }) => seq)).toEqual([1]);
  await waitFor(() => expect(harness.closed).toHaveLength(1));
  await waitFor(() => {
    const recovered = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(recovered).toMatchObject({
      type: "excalidraw",
      source: "https://excalidraw.com",
      elements: [expect.objectContaining({ id: "recovered-shape", x: 20 })],
      files: {},
    });
  });
});

it("names a deletion over a refused save as what stopped the bound document", async () => {
  render(<Harness workspaceId="ws-1" path="notes/a.md" />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("true");
  expect(screen.getByTestId("read-only-reason").textContent).toBe("none");

  harness.rejectNextApplyAsTooLarge();
  act(() => screen.getByTestId("type").click());
  await flushLocalBatch();
  await waitFor(() =>
    expect(screen.getByTestId("read-only-reason").textContent).toBe("permanent-failure"),
  );
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("false");

  harness.emit("deleted", 1);
  await waitFor(() => expect(screen.getByTestId("read-only-reason").textContent).toBe("deleted"));
  expect(screen.getByTestId("permanent-failure-transition").textContent).toBe("true");
});

it("reports a capacity refusal once with a guarded retry and keeps the edit", async () => {
  const reportError = vi.fn();
  const view = render(<Harness workspaceId="ws-1" path="notes/a.md" reportError={reportError} />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  act(() => screen.getByTestId("type").click());
  await flushLocalBatch();
  harness.emit("error", 1, undefined, true);
  expect(screen.getByTestId("save-error").textContent).toContain(
    "too many authors have unsaved edits",
  );
  expect(reportError).toHaveBeenCalledTimes(1);
  const [message, error, retry] = reportError.mock.calls[0]!;
  expect(message).toContain("notes/a.md");
  expect(error).toBeInstanceOf(Error);
  expect(retry).toBeTypeOf("function");
  harness.emit("error", 1, undefined, true);
  expect(reportError).toHaveBeenCalledTimes(1);
  const before = lastBoundDoc!.getText("plainText").toString();
  await act(async () => retry());
  await waitFor(() => expect(harness.openCount()).toBe(2));
  expect(lastBoundDoc!.getText("plainText").toString()).toBe(before);
  view.rerender(<Harness workspaceId="ws-2" path="notes/b.md" reportError={reportError} />);
  await waitFor(() => expect(harness.openCount()).toBe(3));
  act(() => retry());
  expect(harness.openCount()).toBe(3);
});
