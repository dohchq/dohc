// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { useEngineDoc } from "./useEngineDoc";
import { useAuthorCapacityNotice } from "./useAuthorCapacityNotice";
import { harnessBridge } from "./engineDocSaveStateTestHarness";

let lastBoundDoc: Y.Doc | null = null;

function Harness(props: {
  workspaceId: string;
  path: string;
  kind?: "richdoc" | "scene";
  reportError?: Parameters<typeof useAuthorCapacityNotice>[0]["reportError"];
}) {
  const sceneVersion = useRef(1);
  const [retryKey, setRetryKey] = useState(0);
  const engine = useEngineDoc({
    workspaceId: props.workspaceId,
    path: props.path,
    enabled: true,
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
      <span data-testid="save-unanswered">{String(engine.saveUnanswered)}</span>
      <span data-testid="available">{String(engine.available)}</span>
      <span data-testid="engine-may-edit">{String(engine.engineMayEdit)}</span>
      <span data-testid="read-only-reason">{engine.readOnlyReason ?? "none"}</span>
      <span data-testid="read-only-transition">{String(engine.readOnlyWhileEditing)}</span>
      <span data-testid="draft">{drafts.at(-1)?.text ?? "none"}</span>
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
    </div>
  );
}

let harness: ReturnType<typeof harnessBridge>;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  harness = harnessBridge();
  vi.stubGlobal("dohcDesktop", harness.api);
  resetOrphanedDrafts();
  lastBoundDoc = null;
});

afterEach(async () => {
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

it("tells a save that got no answer from one that was refused", async () => {
  render(<Harness workspaceId="ws-1" path="notes/a.md" />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  const unanswered = () => screen.getByTestId("save-unanswered").textContent;
  harness.emit("error", 1, false, { reason: null, unanswered: true });
  expect(unanswered()).toBe("true");
  harness.emit("error", 1, false, { reason: "read-only" });
  expect(unanswered()).toBe("false");
});

it("reports a capacity refusal once with a guarded retry and keeps the edit", async () => {
  const reportError = vi.fn();
  const view = render(<Harness workspaceId="ws-1" path="notes/a.md" reportError={reportError} />);
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  act(() => screen.getByTestId("type").click());
  await flushLocalBatch();
  harness.emit("error", 1, true);
  expect(screen.getByTestId("save-error").textContent).toContain(
    "too many authors have unsaved edits",
  );
  expect(reportError).toHaveBeenCalledTimes(1);
  const [message, error, retry] = reportError.mock.calls[0]!;
  expect(message).toContain("notes/a.md");
  expect(error).toBeInstanceOf(Error);
  expect(retry).toBeTypeOf("function");
  harness.emit("error", 1, true);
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
