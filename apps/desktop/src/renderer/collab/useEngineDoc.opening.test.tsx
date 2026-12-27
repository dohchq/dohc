// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { OpenEngineYDocSessionResult, WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { useEngineDoc } from "./useEngineDoc";

// What every render pass reported, in order. The effect that issues an open
// runs after the pass that scheduled it, so only a render log can see what
// that pass told the caller — the settled DOM cannot.
let renderedWithDoc: boolean[] = [];

beforeEach(() => {
  renderedWithDoc = [];
});

afterEach(async () => {
  cleanup();
  await disposeEngineDocLeasesForTests();
  vi.unstubAllGlobals();
});

function Harness(props: { path: string; workspaceId?: string }) {
  const engine = useEngineDoc({
    workspaceId: props.workspaceId ?? "ws-1",
    path: props.path,
    enabled: true,
  });
  renderedWithDoc.push(engine.doc !== null);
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
  const open = deferred<OpenEngineYDocSessionResult>();
  const api = {
    openEngineYDocSession: vi.fn(() => open.promise),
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
    bind() {
      const doc = new Y.Doc();
      doc.getText("plainText").insert(0, "seed");
      open.resolve({
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        lineageGeneration: 1,
      });
      doc.destroy();
    },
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
  renderedWithDoc = [];
  first.bind();
  await waitFor(() => expect(second.api.closeEngineYDocSession).toHaveBeenCalledOnce());
  expect(screen.getByTestId("opening").textContent).toBe("true");
  expect(screen.getByTestId("available").textContent).toBe("false");
  expect(renderedWithDoc).not.toContain(true);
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

it.each([
  ["capture-held", { captureHeld: true, outsideWriteWaiting: true }],
  ["outside-write-waiting", { outsideWriteWaiting: true, notInVersion: true }],
  ["not-in-version", { notInVersion: true }],
  [
    "shared-waiting",
    { sharedWaiting: { state: "offline", message: "Offline" }, liveHostUnavailable: true },
  ],
  ["live-host-unavailable", { liveHostUnavailable: true }],
  ["document-unavailable", { documentUnavailable: true }],
  ["artifact-assets-invalid", { artifactAssetsInvalid: true }],
  ["engine-may-hold-document", { engineMayHoldDocument: true }],
  ["removal-in-progress", { removalInProgress: { operation: "move", message: "Moving" } }],
  ["none", {}],
] satisfies [string, Partial<OpenEngineYDocSessionResult>][])(
  "reports %s when the engine does not open a document",
  async (reason, flags) => {
    vi.stubGlobal("dohcDesktop", {
      ...deferredBridge().api,
      openEngineYDocSession: async () => ({ available: false, ...flags }),
    });
    render(<Harness path="notes/a.md" />);
    await waitFor(() => expect(screen.getByTestId("opening").textContent).toBe("false"));
    expect(screen.getByTestId("read-only-reason").textContent).toBe(reason);
    expect(screen.getByTestId("engine-may-edit").textContent).toBe(String(reason === "none"));
  },
);

it("takes no edits while the open has not answered, and names no reason yet", async () => {
  const bridge = deferredBridge();
  vi.stubGlobal("dohcDesktop", bridge.api);

  render(<Harness path="notes/a.md" />);

  await waitFor(() => expect(bridge.api.openEngineYDocSession).toHaveBeenCalledOnce());
  expect(screen.getByTestId("opening").textContent).toBe("true");
  expect(screen.getByTestId("engine-may-edit").textContent).toBe("false");
  expect(screen.getByTestId("read-only-reason").textContent).toBe("none");
});

it("opens a page waiting for its live host again when a save to another file shares the status change's batch", async () => {
  const paths = ["notes/other.md"];
  const bridge = deferredBridge();
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const open = vi.fn<() => Promise<OpenEngineYDocSessionResult>>(async () => ({
    available: false,
    liveHostUnavailable: true,
  }));
  vi.stubGlobal("dohcDesktop", {
    ...bridge.api,
    openEngineYDocSession: open,
    onWorkspaceActivity: (listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const statusChanged = () =>
    act(() => {
      for (const listener of listeners) listener({ workspaceId: "ws-1", chatChanged: true, paths });
    });
  render(<Harness path="notes/a.md" />);
  await waitFor(() => expect(screen.getByTestId("live-host-unavailable").textContent).toBe("true"));
  expect(open).toHaveBeenCalledOnce();

  open.mockImplementation(bridge.api.openEngineYDocSession);
  statusChanged();
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  bridge.bind();
  await waitFor(() => expect(screen.getByTestId("available").textContent).toBe("true"));
  statusChanged();
  expect(open).toHaveBeenCalledTimes(2);
});
