// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReadEngineMomentResult } from "../../ipc/bridgeContract";
import { engineMomentDetailForIpc } from "../../ipc/engineHistoryIpc";
import type { WorkspaceEngineMomentDetail } from "../../workspaces/workspaceEngineCapture";
import { EngineMomentDiffPage } from "./EngineMomentDiffPage";
import { momentDiffTabPath } from "./workbenchState";
import { neutralHistoryPresentations } from "../../testing/historyPageFixture";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const noop = () => {};
const side = (text: string, sha: string) => ({
  path: "docs/a.md",
  contentKind: "text" as const,
  sha256: sha.repeat(64),
  byteLength: text.length,
  text,
});
function detail(syncRecordOnly: boolean): WorkspaceEngineMomentDetail {
  return {
    protected: false,
    moment: {
      id: "m-1",
      workspaceId: "workspace",
      versionId: "main",
      objectId: "object",
      path: "docs/a.md",
      recordedAtMs: 2,
      operation: "write",
      metadata: { origin: "sync" },
      payload: { before: side("Before", "a"), after: side("Saved elsewhere", "b") },
      ...(syncRecordOnly ? { syncRecordOnly: true } : {}),
    },
  };
}
const names = {
  named: () => "Someone",
  agent: () => "Owner",
  person: () => undefined,
  automation: (automationId: string) => ({ name: automationId }),
  presentations: neutralHistoryPresentations,
};

function renderPage(syncRecordOnly: boolean, laterRecordOnly = syncRecordOnly) {
  let read = 0;
  const restoreEngineMomentFile = vi.fn(async () => ({
    restored: "text" as const,
    restoredMomentId: "m-2",
    path: "docs/a.md",
  }));
  vi.stubGlobal("dohcDesktop", {
    readEngineMoment: vi.fn(async () =>
      ReadEngineMomentResult.parse({
        moment: engineMomentDetailForIpc(
          detail(read++ === 0 ? syncRecordOnly : laterRecordOnly),
          names,
        ),
      }),
    ),
    restoreEngineMomentFile,
  });
  const page = (historyAnswer: object | null) => (
    <EngineMomentDiffPage
      workspaceId="workspace"
      tabPath={momentDiffTabPath("m-1")}
      onBeforeRestore={async () => noop}
      onOpenFile={noop}
      onOpenRulesFile={noop}
      onPathResolved={noop}
      registerActiveUndo={noop}
      onRestored={noop}
      onStopAndRestore={noop}
      onError={noop}
      onSettled={noop}
      historyAnswer={historyAnswer}
      onReopenRestore={noop}
      restoreRequested={false}
      onRestoreRequestTaken={noop}
    />
  );
  const view = render(page(null));
  return {
    restore: restoreEngineMomentFile,
    answerAgain: () => view.rerender(page({})),
  };
}

it("offers no restore for a save kept in History only, and says why", async () => {
  const { restore } = renderPage(true);
  const button = (await screen.findByTestId("engine-diff-restore-file")) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(button.title).toBe("A save recorded in History only cannot be restored.");
  expect(screen.getByTestId("engine-diff-record-only").textContent).toBe(
    "Recorded in History only, so it cannot be restored. Its text may be in a “(recovered …)” copy beside the note or at the top of the workspace.",
  );
  fireEvent.click(button);
  expect(restore).not.toHaveBeenCalled();
});

it("keeps restore for an ordinary synced save", async () => {
  const { restore } = renderPage(false);
  const button = (await screen.findByTestId("engine-diff-restore-file")) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  expect(screen.queryByTestId("engine-diff-record-only")).toBeNull();
  fireEvent.click(button);
  await vi.waitFor(() =>
    expect(restore).toHaveBeenCalledWith({ workspaceId: "workspace", momentId: "m-1" }),
  );
});

it("offers restore once sync makes a History-only save restorable", async () => {
  const { answerAgain } = renderPage(true, false);
  const button = (await screen.findByTestId("engine-diff-restore-file")) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  answerAgain();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(screen.queryByTestId("engine-diff-record-only")).toBeNull();
});
