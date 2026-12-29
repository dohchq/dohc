// @vitest-environment jsdom
import { deferred } from "../../testing/deferred";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { engineMomentDetailForIpc } from "../../ipc/engineHistoryIpc";
import type { WorkspaceEngineMomentDetail } from "../../workspaces/workspaceEngineCapture";
import { EngineMomentDiffPage } from "./EngineMomentDiffPage";
import { neutralHistoryPresentations } from "../../testing/historyPageFixture";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const noop = () => {};
const stopAndRestore = vi.fn();
const restoreEngineMomentFile = vi.fn();
const onError = vi.fn();
const base = {
  id: "baseline",
  workspaceId: "workspace",
  versionId: "main",
  objectId: "object",
  path: "docs/a.md",
  recordedAtMs: 2,
  operation: "write" as const,
  metadata: { origin: "local-file" as const },
};
const text = {
  path: base.path,
  contentKind: "text" as const,
  sha256: "a".repeat(64),
  byteLength: 5,
  text: "Hello",
};
const textDetail: WorkspaceEngineMomentDetail = {
  protected: false,
  moment: { ...base, payload: { before: null, after: text } },
};

async function open(
  detail: WorkspaceEngineMomentDetail,
  opensOthers = true,
  overrides: Partial<React.ComponentProps<typeof EngineMomentDiffPage>> = {},
) {
  const moment = engineMomentDetailForIpc(detail, {
    named: () => "Someone you shared with",
    agent: () => "Owner",
    person: () => undefined,
    automation: (automationId) => ({ name: automationId, collection: "Tasks" }),
    accountPerson: () => null,
    presentations: neutralHistoryPresentations,
  });
  vi.stubGlobal("dohcDesktop", {
    restoreEngineMomentFile,
    readEngineMoment: vi.fn().mockResolvedValue({ moment }),
  });
  const view = render(
    <EngineMomentDiffPage
      workspaceId="workspace"
      momentId={moment.id}
      onBeforeRestore={async () => noop}
      onOpenFile={opensOthers ? noop : undefined}
      onOpenRulesFile={noop}
      onPathResolved={noop}
      registerActiveUndo={noop}
      onRestored={noop}
      onStopAndRestore={opensOthers ? stopAndRestore : undefined}
      onError={onError}
      onSettled={noop}
      historyAnswer={null}
      onReopenRestore={noop}
      restoreRequested={false}
      onRestoreRequestTaken={noop}
      {...overrides}
    />,
  );
  await screen.findByTestId("engine-diff-restore-file");
  if (opensOthers) fireEvent.click(screen.getByTestId("engine-diff-more"));
  return { moment, view };
}

it("announces a completed restore after unmount", async () => {
  const order: string[] = [];
  const pending = deferred<{ restored: "text"; restoredMomentId: string }>();
  restoreEngineMomentFile.mockReturnValueOnce(pending.promise);
  const { view } = await open(
    {
      protected: false,
      moment: { ...base, payload: { before: { ...text, text: "Prior" }, after: text } },
    },
    true,
    {
      onBeforeRestore: async () => () => {
        order.push("release");
      },
      onRestored: () => {
        order.push("restored");
      },
    },
  );
  fireEvent.click(screen.getByTestId("engine-diff-more"));
  fireEvent.click(screen.getByTestId("engine-diff-restore-file"));
  await vi.waitFor(() => expect(restoreEngineMomentFile).toHaveBeenCalledOnce());
  view.unmount();
  await act(async () => {
    pending.resolve({ restored: "text", restoredMomentId: "restore-2" });
    await pending.promise;
  });
  expect(order).toEqual(["restored", "release"]);
});

it("keeps a removed file closed when Undo restore fails", async () => {
  restoreEngineMomentFile
    .mockResolvedValueOnce({ restored: "deleted", path: base.path, restoredMomentId: "restored" })
    .mockRejectedValueOnce(new Error("Not ready"));
  await open(textDetail);
  fireEvent.click(screen.getByTestId("engine-diff-more"));
  fireEvent.click(screen.getByTestId("engine-diff-restore-file"));
  const undo = await screen.findByTestId("engine-diff-undo-restore");
  expect(screen.queryByTestId("engine-diff-title-open-file")).toBeNull();
  fireEvent.click(undo);
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(screen.queryByTestId("engine-diff-title-open-file")).toBeNull();
  expect(screen.queryByTestId("engine-diff-more")).toBeNull();
  expect(undo.textContent).toBe("Undo restore");
});

it("offers Copy your version on a recovery change only, and copies the kept file whole", async () => {
  await open(textDetail);
  expect(screen.queryByRole("button", { name: "Copy your version" })).toBeNull();
  cleanup();
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  for (const origin of ["capture-recovery", "capture-recovery-cleared"] as const) {
    await open({
      protected: false,
      moment: {
        ...base,
        metadata: { origin },
        payload: { before: { ...text, text: "# Plan\n\nKept typing.\n" }, after: text },
      },
    });
    writeText.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Copy your version" }));
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("# Plan\n\nKept typing.\n"),
    );
    cleanup();
  }
});

it("offers Stop and restore only for a change a person the owner shared with, or an Edit link, wrote directly", async () => {
  await open(textDetail);
  expect(screen.queryByTestId("engine-diff-stop-and-restore")).toBeNull();
  cleanup();
  // The relay carries a direct write in as "sync".
  const named: WorkspaceEngineMomentDetail = {
    protected: false,
    moment: {
      ...base,
      path: "docs/collection.yaml",
      metadata: { origin: "sync" },
      authors: [{ kind: "named", userId: "user_ana", grantId: "grant-1", grantGeneration: 1 }],
      payload: { before: null, after: { ...text, path: "docs/collection.yaml" } },
    },
  };
  const { moment } = await open(named);
  expect(moment.namedAuthor).toEqual({ userId: "user_ana", label: "Someone you shared with" });
  fireEvent.click(screen.getByTestId("engine-diff-stop-and-restore"));
  expect(stopAndRestore).toHaveBeenCalledWith({
    target: { kind: "person", userId: "user_ana" },
    label: "Someone you shared with",
  });
  cleanup();
  const linked: WorkspaceEngineMomentDetail = {
    protected: false,
    moment: {
      ...base,
      path: "docs/collection.yaml",
      metadata: { origin: "sync" },
      authors: [{ kind: "link", grantId: "grant-link", grantGeneration: 2, principalId: "holder" }],
      payload: { before: null, after: { ...text, path: "docs/collection.yaml" } },
    },
  };
  await open(linked, false);
  expect(screen.queryByTestId("engine-diff-more")).toBeNull();
  expect(screen.queryByTestId("engine-diff-title-open-file")).toBeNull();
  cleanup();
  await open(linked);
  fireEvent.click(screen.getByTestId("engine-diff-stop-and-restore"));
  expect(stopAndRestore).toHaveBeenLastCalledWith({
    target: { kind: "link", grantId: "grant-link" },
    label: "Edit link",
  });
});
