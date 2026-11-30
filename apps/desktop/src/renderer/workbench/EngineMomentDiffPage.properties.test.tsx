// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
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
const RECORD_ID = `rec_${"a".repeat(26)}`;
const side = (text: string, sha: string) => ({
  path: "trip/Todai-ji.md",
  contentKind: "text" as const,
  sha256: sha.repeat(64),
  byteLength: text.length,
  text,
});
function detail(before: string, after: string): WorkspaceEngineMomentDetail {
  return {
    protected: false,
    moment: {
      id: "m-1",
      workspaceId: "workspace",
      versionId: "main",
      objectId: "object",
      path: "trip/Todai-ji.md",
      recordedAtMs: 2,
      operation: "write",
      metadata: { origin: "local-file" },
      payload: { before: side(before, "a"), after: side(after, "b") },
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

function renderPage(before: string, after: string) {
  vi.stubGlobal("dohcDesktop", {
    readEngineMoment: vi.fn(async () =>
      ReadEngineMomentResult.parse({
        moment: engineMomentDetailForIpc(detail(before, after), names),
      }),
    ),
    restoreEngineMomentFile: vi.fn(),
  });
  render(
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
      historyAnswer={null}
      onReopenRestore={noop}
      restoreRequested={false}
      onRestoreRequestTaken={noop}
    />,
  );
}

it("says a record only gained its id, with nothing to restore", async () => {
  renderPage(
    "---\ntitle: Todai-ji\nday: 2\n---\nThe big Buddha.\n",
    `---\nid: ${RECORD_ID}\ntitle: Todai-ji\nday: 2\n---\nThe big Buddha.\n`,
  );
  expect((await screen.findByTestId("engine-diff-unchanged")).textContent).toBe(
    "dohc gave this record its id. Nothing you see changed.",
  );
  expect(screen.queryByTestId("engine-diff-restore-file")).toBeNull();
  expect(screen.queryByTestId("engine-diff-counts")).toBeNull();
  expect(screen.queryByTestId("engine-diff-lines")).toBeNull();
  expect(screen.queryByTestId("engine-diff-properties")).toBeNull();
});

it("shows changed properties by name and diffs only the text under them", async () => {
  renderPage(
    `---\nid: ${RECORD_ID}\ntitle: Todai-ji\nstatus: todo\n---\nThe big Buddha.\n`,
    `---\nid: ${RECORD_ID}\ntitle: Todai-ji\nstatus: done\nnote: Go early\n---\nThe big Buddha.\nDeer park after.\n`,
  );
  const properties = await screen.findByTestId("engine-diff-properties");
  expect([...properties.querySelectorAll("dt")].map((term) => term.textContent)).toEqual([
    "status",
    "note",
  ]);
  const [status, note] = [...properties.querySelectorAll("dd")];
  expect(status!.querySelector("del")?.textContent).toBe("todo");
  expect(status!.querySelector("ins")?.textContent).toBe("done");
  expect(note!.querySelector("del")).toBeNull();
  expect(note!.querySelector("ins")?.textContent).toBe("Go early");
  const lines = screen.getByTestId("engine-diff-lines");
  expect(lines.textContent).not.toContain("---");
  expect(lines.textContent).not.toContain(RECORD_ID);
  expect(within(lines).getByText("Deer park after.")).toBeTruthy();
  const restore = screen.getByTestId("engine-diff-restore-file") as HTMLButtonElement;
  expect(restore.disabled).toBe(false);
});
