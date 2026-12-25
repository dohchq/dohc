// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineMomentDetailRecord } from "../../ipc/bridgeContract";
import { EngineMomentDiffPage } from "./EngineMomentDiffPage";
import { momentDiffTabPath } from "./workbenchState";

const noop = () => {};

const momentDetail: EngineMomentDetailRecord = {
  id: "m-1",
  versionId: "main",
  path: "notes/plan.md",
  recordedAtMs: 100,
  operation: "write",
  origin: "local-file",
  beforeText: "one\ntwo\n",
  afterText: "one\nthree\n",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("history diff page", () => {
  const bridgeMock = { readEngineMoment: vi.fn() };

  beforeEach(() => {
    bridgeMock.readEngineMoment.mockReset();
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  it("announces a completed restore after unmount", async () => {
    const order: string[] = [];
    let finish!: (value: { restored: "text"; restoredMomentId: string }) => void;
    const pending = new Promise<{ restored: "text"; restoredMomentId: string }>((resolve) => {
      finish = resolve;
    });
    const restoreEngineMomentFile = vi.fn().mockReturnValue(pending);
    bridgeMock.readEngineMoment.mockResolvedValue({ moment: momentDetail });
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
    expect(restoreEngineMomentFile).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => {
      finish({ restored: "text", restoredMomentId: "restore-2" });
      await pending;
    });
    expect(order).toEqual(["restored", "release"]);
  });
});
