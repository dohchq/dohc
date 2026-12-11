// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { useEngineDoc } from "./useEngineDoc";

// What every render pass reported, in order. The effect that issues an open
// runs after the pass that scheduled it, so only a render log can see what
// that pass told the caller — the settled DOM cannot.
type RenderedState = { opening: boolean; available: boolean; hasDoc: boolean };
let rendered: RenderedState[] = [];
let renderedHolds: boolean[] = [];

beforeEach(() => {
  rendered = [];
  renderedHolds = [];
});

afterEach(async () => {
  cleanup();
  await disposeEngineDocLeasesForTests();
  vi.unstubAllGlobals();
});

function Harness(props: {
  path: string;
  workspaceId?: string;
  enabled?: boolean;
  reopenKey?: number;
}) {
  const engine = useEngineDoc({
    workspaceId: props.workspaceId ?? "ws-1",
    path: props.path,
    enabled: props.enabled ?? true,
    ...(props.reopenKey === undefined ? {} : { reopenKey: props.reopenKey }),
  });
  rendered.push({
    opening: engine.opening,
    available: engine.available,
    hasDoc: engine.doc !== null,
  });
  renderedHolds.push(engine.engineMayHoldDocument || engine.openRefusalDetail !== undefined);
  return (
    <div>
      <span data-testid="opening">{String(engine.opening)}</span>
      <span data-testid="engine-may-edit">{String(engine.engineMayEdit)}</span>
      <span data-testid="read-only-reason">{engine.readOnlyReason ?? "none"}</span>
      <span data-testid="live-host-unavailable">{String(engine.liveHostUnavailable)}</span>
      <span data-testid="available">{String(engine.available)}</span>
      <span data-testid="engine-may-hold-document">{String(engine.engineMayHoldDocument)}</span>
      <span data-testid="open-refusal-detail">{engine.openRefusalDetail ?? ""}</span>
    </div>
  );
}

function deferredBridge() {
  const doc = new Y.Doc();
  doc.getText("plainText").insert(0, "seed");
  let settle: ((result: { available: boolean }) => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  const api = {
    openEngineYDocSession: vi.fn(
      () =>
        new Promise<{
          available: boolean;
          initialUpdate?: Uint8Array;
          lineageGeneration?: number;
        }>((resolve, reject) => {
          settle = (result) =>
            resolve(
              result.available
                ? {
                    available: true,
                    initialUpdate: Y.encodeStateAsUpdate(doc),
                    lineageGeneration: 1,
                  }
                : { available: false },
            );
          fail = reject;
        }),
    ),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    onEngineYDocRemoteUpdate: () => () => undefined,
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: () => () => undefined,
    onEngineYDocSaveState: () => () => undefined,
    closeEngineYDocSession: vi.fn(async () => undefined),
  };
  return {
    api,
    bind: () => settle?.({ available: true }),
    refuse: () => settle?.({ available: false }),
    throwOpen: () => fail?.(new Error("daemon gone")),
  };
}

it("does not bind a late open from the previous workspace", async () => {
  const first = deferredBridge(),
    second = deferredBridge();
  vi.stubGlobal("dohcDesktop", {
    ...second.api,
    openEngineYDocSession: ({ workspaceId }: { workspaceId: string }) =>
      workspaceId === "ws-1"
        ? first.api.openEngineYDocSession()
        : second.api.openEngineYDocSession(),
  });
  const view = render(<Harness path="note.md" workspaceId="ws-1" />);
  await waitFor(() => expect(first.api.openEngineYDocSession).toHaveBeenCalledOnce());
  view.rerender(<Harness path="note.md" workspaceId="ws-2" />);
  await waitFor(() => expect(second.api.openEngineYDocSession).toHaveBeenCalledOnce());
  rendered = [];
  first.bind();
  await waitFor(() => expect(second.api.closeEngineYDocSession).toHaveBeenCalledOnce());
  expect(screen.getByTestId("opening").textContent).toBe("true");
  expect(screen.getByTestId("available").textContent).toBe("false");
  expect(rendered.every((state) => !state.hasDoc)).toBe(true);
  second.bind();
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
});

const FROZEN = "INVALID_PARAMS owner-outbox-frozen";

it("keeps a note the engine refused to open out of the writable fallback, with the engine's answer", async () => {
  const bridge = deferredBridge();
  vi.stubGlobal("dohcDesktop", {
    ...bridge.api,
    openEngineYDocSession: vi.fn(async () => ({
      available: false,
      engineRefusedOpen: { detail: FROZEN },
    })),
  });

  render(<Harness path="notes/a.md" />);

  await waitFor(() => expect(screen.getByTestId("open-refusal-detail").textContent).toBe(FROZEN));
  expect(screen.getByTestId("engine-may-hold-document").textContent).toBe("true");
  expect(screen.getByTestId("opening").textContent).toBe("false");
  expect(screen.getByTestId("available").textContent).toBe("false");
});

it("never opens for a document the caller has gated off", () => {
  const bridge = deferredBridge();
  vi.stubGlobal("dohcDesktop", bridge.api);

  render(<Harness path="notes/a.md" enabled={false} />);

  expect(screen.getByTestId("opening").textContent).toBe("false");
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("true");
  expect(screen.getByTestId("read-only-reason").textContent).toBe("none");
  expect(bridge.api.openEngineYDocSession).not.toHaveBeenCalled();
});

it("takes no edits while the open has not answered, and names no reason yet", async () => {
  const bridge = deferredBridge();
  vi.stubGlobal("dohcDesktop", bridge.api);

  render(<Harness path="notes/a.md" />);

  await waitFor(() => expect(bridge.api.openEngineYDocSession).toHaveBeenCalledOnce());
  expect(screen.getByTestId("opening").textContent).toBe("true");
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("false");
  expect(screen.getByTestId("read-only-reason").textContent).toBe("none");
});

function boundAnswer() {
  const doc = new Y.Doc();
  doc.getText("plainText").insert(0, "seed");
  return { available: true, initialUpdate: Y.encodeStateAsUpdate(doc), lineageGeneration: 1 };
}

it.each([
  ["the plain editor", { available: false }, "true", "none"],
  ["a bound document", boundAnswer(), "true", "none"],
  ["capture holding the file", { available: false, captureHeld: true }, "false", "capture-held"],
  [
    "a change made outside dohc that History has not recorded",
    { available: false, outsideWriteWaiting: true },
    "false",
    "outside-write-waiting",
  ],
  [
    "a path not in this version",
    { available: false, notInVersion: true },
    "false",
    "not-in-version",
  ],
  [
    "a live file main could not resolve",
    { available: false, documentUnavailable: true },
    "false",
    "document-unavailable",
  ],
  [
    "a host that cannot take the page",
    { available: false, liveHostUnavailable: true },
    "false",
    "live-host-unavailable",
  ],
  [
    "a shared page waiting for its host",
    { available: false, sharedWaiting: { state: "pending", message: "Opening this page." } },
    "false",
    "shared-waiting",
  ],
  [
    "an open the engine may still hold",
    { available: false, engineMayHoldDocument: true },
    "false",
    "engine-may-hold-document",
  ],
  [
    "an open the engine refused",
    { available: false, engineRefusedOpen: { detail: FROZEN } },
    "false",
    "engine-refused-open",
  ],
  [
    "drawing images that conflict with storage",
    { available: false, artifactAssetsInvalid: true },
    "false",
    "artifact-assets-invalid",
  ],
  [
    "a delete in progress",
    { available: false, removalInProgress: { operation: "delete", message: "Deleting." } },
    "false",
    "removal-in-progress",
  ],
] as const)(
  "answers once whether the engine takes edits after %s",
  async (_name, answer, mayEdit, reason) => {
    const bridge = deferredBridge();
    vi.stubGlobal("dohcDesktop", {
      ...bridge.api,
      openEngineYDocSession: vi.fn(async () => answer),
    });

    render(<Harness path="notes/a.md" />);

    await waitFor(() => expect(screen.getByTestId("opening").textContent).toBe("false"));
    expect(screen.getByTestId("engine-may-edit").textContent).toBe(mayEdit);
    expect(screen.getByTestId("read-only-reason").textContent).toBe(reason);
  },
);
