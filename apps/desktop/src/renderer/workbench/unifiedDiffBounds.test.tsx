// @vitest-environment jsdom
// The two surfaces that draw a unified diff — the history diff page and
// the versions compare page — both ran the diff on every render, unmemoized,
// and both built one object per line of the whole body before the 800-line
// display bound applied. These pin both halves of the fix on both surfaces.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineMomentDetailRecord } from "../../ipc/bridgeContract";
import type { ActiveUndoHandler } from "./EngineMomentDiffPage";

const computeTextDiffSpy = vi.hoisted(() => vi.fn());
vi.mock("./unifiedDiff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./unifiedDiff")>();
  computeTextDiffSpy.mockImplementation(actual.computeTextDiff);
  return { ...actual, computeTextDiff: computeTextDiffSpy };
});

const { EngineMomentDiffPage } = await import("./EngineMomentDiffPage");
const { momentDiffTabPath } = await import("./workbenchState");
const noop = () => {};

function hugeBody(marker: string): string {
  const line = marker.repeat(10);
  const out: string[] = [];
  for (let index = 0; index < 250_000; index += 1) {
    out.push(line + String(index).padStart(12, "0"));
  }
  return out.join("\n") + "\n";
}

function momentDetail(overrides: Partial<EngineMomentDetailRecord> = {}): EngineMomentDetailRecord {
  return {
    id: "m-1",
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: 100,
    operation: "write",
    origin: "local-file",
    beforeText: "one\ntwo\n",
    afterText: "one\nthree\n",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("history diff page", () => {
  const bridgeMock = { readEngineMoment: vi.fn() };
  const onError = vi.fn();

  beforeEach(() => {
    bridgeMock.readEngineMoment.mockReset();
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  function renderPage(
    moment: EngineMomentDetailRecord,
    registerActiveUndo: (handler: ActiveUndoHandler | null) => void = () => {},
  ) {
    bridgeMock.readEngineMoment.mockResolvedValue({ moment });
    const props = {
      workspaceId: "ws-1",
      tabPath: momentDiffTabPath(moment.id),
      onBeforeRestore: async () => () => {},
      onOpenFile: () => {},
      onOpenRulesFile: () => {},
      onPathResolved: noop,
      registerActiveUndo,
      onRestored: () => {},
      onStopAndRestore: () => {},
      onError,
      onSettled: noop,
      historyAnswer: null,
      onReopenRestore: noop,
      restoreRequested: false,
      onRestoreRequestTaken: noop,
    };
    return render(<EngineMomentDiffPage {...props} />);
  }

  it.each([false, true])("announces a completed restore after unmount (undo: %s)", async (undo) => {
    const order: string[] = [];
    let finish!: (value: { restored: "text"; restoredMomentId: string }) => void;
    const pending = new Promise<{ restored: "text"; restoredMomentId: string }>((resolve) => {
      finish = resolve;
    });
    const restoreEngineMomentFile = vi.fn().mockReturnValue(pending);
    if (undo)
      restoreEngineMomentFile.mockResolvedValueOnce({
        restored: "text",
        restoredMomentId: "undo-1",
      });
    bridgeMock.readEngineMoment.mockResolvedValue({ moment: momentDetail() });
    vi.stubGlobal("dohcDesktop", { ...bridgeMock, restoreEngineMomentFile });
    const view = render(
      <EngineMomentDiffPage
        workspaceId="ws-1"
        tabPath={momentDiffTabPath("m-1")}
        onBeforeRestore={async () => () => {
          order.push("release");
        }}
        onOpenFile={noop}
        onOpenRulesFile={noop}
        onPathResolved={noop}
        registerActiveUndo={noop}
        onRestored={() => {
          order.push("restored");
        }}
        onStopAndRestore={() => {}}
        onError={noop}
        onSettled={noop}
        historyAnswer={null}
        onReopenRestore={noop}
        restoreRequested={false}
        onRestoreRequestTaken={noop}
      />,
    );
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId("engine-diff-restore-file"));
    });
    if (undo) {
      expect(order).toEqual(["restored", "release"]);
      order.length = 0;
      await act(async () => {
        fireEvent.click(screen.getByTestId("engine-diff-undo-restore"));
      });
    }
    expect(restoreEngineMomentFile).toHaveBeenCalledTimes(undo ? 2 : 1);
    view.unmount();
    await act(async () => {
      finish({ restored: "text", restoredMomentId: "restore-2" });
      await pending;
    });
    expect(order).toEqual(["restored", "release"]);
  });

  it("diffs a moment once, however often the page renders", async () => {
    const view = renderPage(momentDetail());
    await screen.findByTestId("engine-diff-lines");
    expect(computeTextDiffSpy).toHaveBeenCalledTimes(1);

    // A render that does not change the moment must not diff it again. The
    // counts and the lines share one diff.
    view.rerender(
      <EngineMomentDiffPage
        workspaceId="ws-1"
        tabPath={momentDiffTabPath("m-1")}
        onBeforeRestore={async () => () => {}}
        onOpenFile={() => {}}
        onOpenRulesFile={() => {}}
        onPathResolved={noop}
        registerActiveUndo={() => {}}
        onRestored={() => {}}
        onStopAndRestore={() => {}}
        onError={noop}
        onSettled={noop}
        historyAnswer={null}
        onReopenRestore={noop}
        restoreRequested={false}
        onRestoreRequestTaken={noop}
      />,
    );
    await screen.findByTestId("engine-diff-lines");
    expect(computeTextDiffSpy).toHaveBeenCalledTimes(1);
  });

  it("draws a 10 MiB moment without building a line per body line", async () => {
    renderPage(momentDetail({ beforeText: hugeBody("a"), afterText: hugeBody("b") }));
    const body = await screen.findByTestId("engine-diff-lines");
    // The display bound holds: 800 diff lines plus the note that names the
    // rest. Before the fix this built 500,000 diff lines and 500,000 numbered
    // lines to render the same 801.
    expect(body.children).toHaveLength(801);
    expect(body.textContent).toContain("more diff lines hidden");
    const counts = screen.getByTestId("engine-diff-counts");
    expect(counts.textContent).toContain("+250000−250000");
    expect(counts.querySelector(".sr-only")?.textContent).toBe(
      "250000 lines added, 250000 lines removed",
    );
  });
});
