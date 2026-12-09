// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { FileInspector } from "./FileInspector";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";

const engine = vi.hoisted(() => ({
  state: undefined as unknown as UseEngineDoc,
  listeners: new Set<() => void>(),
}));

vi.mock("./collab/useEngineDoc", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    engine.listeners.add(listener);
    return () => engine.listeners.delete(listener);
  };
  return { useEngineDoc: () => useSyncExternalStore(subscribe, () => engine.state) };
});

function setEngine(state: UseEngineDoc): void {
  act(() => {
    engine.state = state;
    for (const listener of [...engine.listeners]) listener();
  });
}

function engineState(doc: Y.Doc | null): UseEngineDoc {
  return {
    available: doc !== null,
    headSha256: undefined,
    lastSave: null,
    pairedInstalls: 0,
    opening: false,
    doc,
    objectId: "object-1",
    versionId: "version-1",
    saveState: { kind: "saved-here" },
    saveError: null,
    authorCapacity: false,
    notInVersion: false,
    documentUnavailable: false,
    liveHostUnavailable: false,
    engineMayHoldDocument: false,
    artifactAssetsInvalid: false,
    keptEditsPath: null,
    deletedWhileEditing: false,
    goneCause: null,
    deletedDraftId: null,
    recoveryAssets: null,
    permanentFailureWhileEditing: false,
    permanentFailureDraftId: null,
    changedOutside: null,
    outsideWriteWaiting: false,
    unsavedEditsPending: () => false,
    readOnlyWhileEditing: false,
    readOnlyDraftId: null,
    readOnlyCause: null,
    retryReplacement: null,
    replacedDraftIds: [],
    removalInProgress: null,
    artifactAssets: [],
    readArtifactAsset: async () => {
      throw new Error("no artifact asset");
    },
    flushPendingLocalUpdates: async () => undefined,
  };
}

function makeBridge(): DohcDesktopBridge {
  return {
    onWorkspaceActivity: vi.fn(() => () => undefined),
    onNoticesChanged: vi.fn(() => () => undefined),
    readHeldChange: vi.fn(async () => ({ change: null })),
    readWorkspaceText: vi.fn(async () => ({
      text: "# Plan\n",
      truncated: false,
      contentHash: "sha256:test",
    })),
    writeWorkspaceText: vi.fn(async () => ({
      status: "written" as const,
      contentHash: "sha256:test",
    })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" as const }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    writeWorkspaceAsset: vi.fn(async () => undefined),
  } as unknown as DohcDesktopBridge;
}

// The shell's key: history growth plus version, mount, and share epochs.
function inspector(history: number, other = 0) {
  return (
    <FileInspector
      workspaceId="ws-1"
      path="a.md"
      refreshKey={history + other}
      historyKey={history}
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("FileInspector history growth on a live note", () => {
  let bridge: DohcDesktopBridge;
  beforeAll(async () => {
    await Promise.all([
      import("@dohc/ydoc-projection/body-sequence-editor"),
      import("@dohc/ydoc-projection/body-sequence-tiptap"),
    ]);
  }, 30_000);

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    bridge = makeBridge();
    vi.stubGlobal("dohcDesktop", bridge);
  });

  afterEach(() => {
    cleanup();
    resetSharedLocalDocumentsForTests();
    vi.unstubAllGlobals();
  });

  it("does not reread the file per History entry while its session is bound", async () => {
    engine.state = engineState(markdownToYDoc("# Plan\n"));
    const view = render(inspector(1));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").getAttribute("data-state")).toBe("saved"),
    );
    await settle();
    const reads = vi.mocked(bridge.readWorkspaceText).mock.calls.length;
    // Typing settles into History entries: ten of them.
    for (let history = 2; history <= 11; history += 1) {
      view.rerender(inspector(history));
      await settle();
    }
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads);

    // A version switch, share pull, or mount change still rereads.
    view.rerender(inspector(11, 1));
    await waitFor(() => expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads + 1));

    // The session unbinds: the held history growth rereads once.
    setEngine(engineState(null));
    await waitFor(() => expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads + 2));
    await settle();
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads + 2);
  });

  it("rereads per History entry when no session is bound", async () => {
    engine.state = engineState(null);
    const view = render(inspector(1));
    await waitFor(() => expect(bridge.readWorkspaceText).toHaveBeenCalled());
    await settle();
    const reads = vi.mocked(bridge.readWorkspaceText).mock.calls.length;
    for (let history = 2; history <= 4; history += 1) {
      view.rerender(inspector(history));
      await settle();
    }
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads + 3);
  });
});
