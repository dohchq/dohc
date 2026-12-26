// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDIT_HISTORY_EVENTS } from "../../ipc/channels";
import { Overlay } from "../Overlay";
import { CanvasHomeHistoryModal } from "./CanvasHomeHistoryModal";

const mocks = vi.hoisted(() => ({
  undoRun: vi.fn(async () => undefined),
  refresh: vi.fn(async () => undefined),
  activityListener: null as null | ((event: { workspaceId?: string }) => void),
  diffProps: {
    current: null as null | {
      tabPath?: string;
      onPathResolved?: (momentId: string, path: string | null) => void;
      registerActiveUndo?: (
        handler: { acceptsEvent: (event: Event) => boolean; run: () => Promise<void> } | null,
      ) => void;
    },
  },
  diffReadCount: { current: 0 },
}));

vi.mock("../shell/useHistoryPage", () => ({
  useHistoryPage: () => ({
    history: { moments: [], hasMore: false },
    loading: false,
    loadingMore: false,
    error: null,
    refresh: mocks.refresh,
    loadMore: vi.fn(),
  }),
}));

vi.mock("../workbench/EngineHistory", () => ({
  EngineHistoryView: (props: { onOpenMoment: (momentId: string, path: string) => void }) => (
    <button type="button" onClick={() => props.onOpenMoment("moment-1", "notes/a.md")}>
      Open moment 1
    </button>
  ),
}));

vi.mock("../workbench/EngineMomentDiffPage", async () => {
  const { useEffect } = await import("react");
  return {
    EngineMomentDiffPage: (props: {
      tabPath: string;
      onPathResolved?: (momentId: string, path: string | null) => void;
      registerActiveUndo?: (
        handler: { acceptsEvent: (event: Event) => boolean; run: () => Promise<void> } | null,
      ) => void;
    }) => {
      mocks.diffProps.current = props;
      const { tabPath, onPathResolved, registerActiveUndo } = props;
      useEffect(() => {
        mocks.diffReadCount.current += 1;
        onPathResolved?.("moment-1", "notes/a.md");
      }, [tabPath, onPathResolved]);
      useEffect(() => {
        registerActiveUndo?.({
          acceptsEvent: () => true,
          run: mocks.undoRun,
        });
        return () => registerActiveUndo?.(null);
      }, [registerActiveUndo]);
      return <div data-testid="mock-diff">{tabPath}</div>;
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.diffReadCount.current = 0;
  mocks.diffProps.current = null;
  mocks.activityListener = null;
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    onWorkspaceActivity: (listener: (event: { workspaceId?: string }) => void) => {
      mocks.activityListener = listener;
      return () => {
        if (mocks.activityListener === listener) mocks.activityListener = null;
      };
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CanvasHomeHistoryModal", () => {
  it("ignores ordinary keys like Tab and only undoes on the undo shortcut or menu undo event", async () => {
    render(
      <CanvasHomeHistoryModal
        workspaceId="ws-1"
        initialMoment={{ momentId: "moment-1", path: "notes/a.md" }}
        beginLineageOperation={async () => () => undefined}
        onRestored={vi.fn()}
        onOpenFile={vi.fn()}
        onStopAndRestore={vi.fn()}
        onError={vi.fn()}
        onSettled={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.findByTestId("mock-diff");

    fireEvent.keyDown(window, { key: "Tab" });
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.undoRun).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(mocks.undoRun).toHaveBeenCalledTimes(1));

    await act(async () => {
      window.dispatchEvent(new CustomEvent(EDIT_HISTORY_EVENTS.undo, { cancelable: true }));
    });
    await waitFor(() => expect(mocks.undoRun).toHaveBeenCalledTimes(2));
  });
  it("reads again for another file, and offers nothing that would open below it", async () => {
    const modal = (filePath: string) => (
      <CanvasHomeHistoryModal
        workspaceId="ws-1"
        filePath={filePath}
        beginLineageOperation={async () => () => undefined}
        onRestored={vi.fn()}
        onError={vi.fn()}
        onSettled={vi.fn()}
        onClose={vi.fn()}
      />
    );
    const { rerender } = render(modal("a.md"));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    rerender(modal("b.md"));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
  });
  it("leaves the undo shortcut to a dialog open over History", async () => {
    const modal = (above: boolean) => (
      <>
        <CanvasHomeHistoryModal
          workspaceId="ws-1"
          initialMoment={{ momentId: "moment-1", path: "notes/a.md" }}
          beginLineageOperation={async () => () => undefined}
          onRestored={vi.fn()}
          onOpenFile={vi.fn()}
          onStopAndRestore={vi.fn()}
          onError={vi.fn()}
          onSettled={vi.fn()}
          onClose={vi.fn()}
        />
        {above ? (
          <Overlay onClose={vi.fn()} panelProps={{ "aria-label": "Undo run" }}>
            <button type="button" disabled>
              Undo run
            </button>
          </Overlay>
        ) : null}
      </>
    );
    const { rerender } = render(modal(true));
    await screen.findByTestId("mock-diff");
    // A button that turns disabled as it runs leaves the focus on the page.
    (document.activeElement as HTMLElement | null)?.blur();

    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(EDIT_HISTORY_EVENTS.undo, { cancelable: true }));
    });
    expect(mocks.undoRun).not.toHaveBeenCalled();

    // Once that dialog closes, the shortcut undoes the restore again.
    rerender(modal(false));
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    await waitFor(() => expect(mocks.undoRun).toHaveBeenCalledTimes(1));
  });
});
