// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { EngineDocInput } from "./collab/engineDocLease";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "./refreshCauses";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";

const engine = vi.hoisted(() => ({
  state: undefined as unknown as UseEngineDoc,
  listeners: new Set<() => void>(),
  input: undefined as unknown as EngineDocInput,
}));

vi.mock("./collab/useEngineDoc", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    engine.listeners.add(listener);
    return () => engine.listeners.delete(listener);
  };
  return {
    useEngineDoc: (input: EngineDocInput) => {
      engine.input = input;
      return useSyncExternalStore(subscribe, () => engine.state);
    },
  };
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

function inspector(causes: Partial<RefreshCauses>) {
  return (
    <FileInspector
      workspaceId="ws-1"
      path="a.md"
      refreshCauses={{ ...NO_REFRESH_CAUSES, ...causes }}
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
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
    const causes: RefreshCauses = { ...NO_REFRESH_CAUSES, history: 1 };
    const view = render(inspector(causes));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").getAttribute("data-state")).toBe("saved"),
    );
    await settle();
    const reads = vi.mocked(bridge.readWorkspaceText).mock.calls.length;
    const move = async (cause: keyof RefreshCauses) => {
      Object.assign(causes, { [cause]: causes[cause] + 1 });
      view.rerender(inspector(causes));
      await settle();
    };
    // Typing settles into History entries: ten of them.
    for (let entry = 0; entry < 10; entry += 1) await move("history");
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads);

    // Verified edit access changes no content.
    await move("shareEditVerified");
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(reads);

    // A mount pull, a share pull and a version switch each reread once.
    let expected = reads;
    for (const cause of ["mount", "share", "version"] as const) {
      await move(cause);
      expected += 1;
      await waitFor(() => expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(expected));
    }

    // The session unbinds: the held history growth rereads once.
    setEngine(engineState(null));
    await waitFor(() => expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(expected + 1));
    await settle();
    expect(bridge.readWorkspaceText).toHaveBeenCalledTimes(expected + 1);
  });

  it("keeps a bound note's session through a share pull, and opens a note whose session ended again", async () => {
    engine.state = engineState(markdownToYDoc("# Plan\n"));
    const view = render(inspector({ version: 1 }));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").getAttribute("data-state")).toBe("saved"),
    );
    const opened = { reopenKey: engine.input.reopenKey, retryKey: engine.input.retryKey ?? 0 };

    // A pull that changed files leaves the live session alone.
    view.rerender(inspector({ version: 1, share: 1 }));
    await settle();
    expect({ reopenKey: engine.input.reopenKey, retryKey: engine.input.retryKey }).toEqual(opened);

    // A note whose file was gone opens again when a pull brings it back.
    setEngine({ ...engineState(null), documentUnavailable: true });
    view.rerender(inspector({ version: 1, share: 2 }));
    await waitFor(() => expect(engine.input.retryKey).toBe(opened.retryKey + 1));

    // A note refused while editing opens again once edit access is verified.
    setEngine({ ...engineState(null), readOnlyWhileEditing: true });
    view.rerender(inspector({ version: 1, share: 2, shareEditVerified: 1 }));
    await waitFor(() => expect(engine.input.retryKey).toBe(opened.retryKey + 2));
    expect(engine.input.reopenKey).toBe(opened.reopenKey);
  });
});
