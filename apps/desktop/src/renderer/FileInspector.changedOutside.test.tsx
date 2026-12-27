// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { saveProblem } from "@dohc/workspace-contracts/save-state";
import { otherAccountOpen } from "../ipc/sharedDocumentOpenState";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { EngineDocInput } from "./collab/engineDocLease";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { idleEngineDoc } from "./FileInspector.engine-fixture";
import { FileInspector } from "./FileInspector";
import { CHANGED_OUTSIDE_NOTICE } from "./MarkdownView";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";

const engine = vi.hoisted(() => ({
  state: undefined as unknown as UseEngineDoc,
  listeners: new Set<() => void>(),
  retryKeys: [] as number[],
  boundRetryKey: 0,
}));
const retryKeys = engine.retryKeys;
vi.mock("./collab/useEngineDoc", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    engine.listeners.add(listener);
    return () => engine.listeners.delete(listener);
  };
  return {
    useEngineDoc: (input: EngineDocInput) => {
      if (engine.retryKeys.at(-1) !== input.retryKey) engine.retryKeys.push(input.retryKey ?? 0);
      const state = useSyncExternalStore(subscribe, () => engine.state);
      return (input.retryKey ?? 0) === engine.boundRetryKey
        ? state
        : {
            ...state,
            available: false,
            opening: true,
            engineMayEdit: false,
            doc: null,
            changedOutside: null,
          };
    },
  };
});
function setEngine(state: UseEngineDoc): void {
  act(() => {
    engine.state = state;
    engine.boundRetryKey = engine.retryKeys.at(-1) ?? 0;
    for (const listener of [...engine.listeners]) listener();
  });
}

function engineState(doc: Y.Doc, changedOutside: UseEngineDoc["changedOutside"]): UseEngineDoc {
  return {
    ...idleEngineDoc(),
    available: true,
    changedOutside,
    doc,
    objectId: "object-1",
    versionId: "version-1",
    saveState:
      changedOutside === "unsaved"
        ? saveProblem("changed-on-disk", "The file changed on disk.")
        : { kind: "saved-here" },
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

describe("FileInspector page notices", () => {
  beforeAll(async () => {
    await Promise.all([
      import("@dohc/ydoc-projection/body-sequence-editor"),
      import("@dohc/ydoc-projection/body-sequence-tiptap"),
    ]);
  }, 30_000);

  beforeEach(() => {
    retryKeys.length = 0;
    engine.boundRetryKey = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("dohcDesktop", makeBridge());
  });

  afterEach(() => {
    cleanup();
    resetSharedLocalDocumentsForTests();
    vi.unstubAllGlobals();
  });

  it("offers to switch accounts when a shared page is waiting for its recipient", async () => {
    const onSwitchAccount = vi.fn();
    engine.state = {
      ...idleEngineDoc(),
      engineMayEdit: false,
      readOnlyReason: "shared-waiting",
      liveHostUnavailable: true,
      sharedWaiting: otherAccountOpen("other@dohc.test"),
    };
    render(<FileInspector workspaceId="ws-1" path="a.md" onSwitchAccount={onSwitchAccount} />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch account" }));
    expect(onSwitchAccount).toHaveBeenCalledOnce();
    expect(retryKeys).toEqual([0]);
  });

  async function openNote(): Promise<void> {
    engine.state = engineState(markdownToYDoc("# Plan\n"), null);
    render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").getAttribute("data-state")).toBe("saved"),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("does not reload by itself over an edit main has not confirmed", async () => {
    await openNote();
    setEngine({
      ...engineState(markdownToYDoc("# Plan typed\n"), "saved"),
      unsavedEditsPending: () => true,
    });
    expect(await screen.findByTestId("changed-outside-notice")).toBeTruthy();
    expect(retryKeys).toEqual([0]);
  });

  it("keeps unsaved text until the person chooses Reload", async () => {
    await openNote();
    setEngine(engineState(markdownToYDoc("# Plan typed\n"), "unsaved"));
    const notice = await screen.findByTestId("changed-outside-notice");
    expect(CHANGED_OUTSIDE_NOTICE).toBe("This file changed outside dohc.");
    expect(notice.textContent).toContain(CHANGED_OUTSIDE_NOTICE);
    expect(notice.textContent).not.toContain("History");
    expect(screen.getByTestId("markdown-save-state").getAttribute("title")).toBe(
      CHANGED_OUTSIDE_NOTICE,
    );
    expect(retryKeys).toEqual([0]);
    const reload = screen.getByRole("button", { name: "Reload" });
    reload.focus();
    expect(document.activeElement).toBe(reload);
    fireEvent.click(reload);
    await waitFor(() => expect(retryKeys).toEqual([0, 1]));
  });
});
