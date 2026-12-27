// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  PendingStopAndRestoresResult,
  StopAndRestoreResult,
  UndoStopAndRestorePayload,
  UndoStopAndRestoreResult,
} from "../ipc/bridgeContract";
import { StopAndRestoreDialog, useStopAndRestore } from "./StopAndRestoreDialog";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetCollectionFieldWritesForTests } from "./collections/recordFieldWrites";

const WORKSPACE = "workspace";
const ANA = {
  target: { kind: "person", userId: "user_ana" },
  label: "ana@example.com (Edit)",
} as const;
const LINK = { target: { kind: "link", grantId: "grant-link" }, label: "Edit link" } as const;
const onCollectionAutomationsChanged = () => () => undefined;

const row = (overrides: Record<string, unknown>) => ({
  shareId: "share",
  workspaceId: WORKSPACE,
  grantId: "grant",
  recipientUserId: "user_ana",
  recipientEmail: "ana@example.com",
  access: "edit",
  revokedAtMs: null,
  generation: 1,
  createdAtMs: 1,
  shareCode: "code",
  selector: { paths: ["trip"], versionId: null },
  ...overrides,
});

function fixture(
  results: Array<StopAndRestoreResult | Error>,
  first: typeof ANA | typeof LINK = ANA,
  recovered?: PendingStopAndRestoresResult,
) {
  const stopAndRestore = vi.fn(async () => {
    const next = results.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });
  const restoredPaths = new Map(
    results.flatMap((result) =>
      !(result instanceof Error) && result.status === "restored"
        ? result.restored.map((file) => [file.restoredMomentId, file.path] as const)
        : [],
    ),
  );
  const undoStopAndRestore = vi.fn(
    async ({
      restoredMomentIds,
    }: UndoStopAndRestorePayload): Promise<UndoStopAndRestoreResult> => ({
      errorMessage: null,
      files: [...restoredMomentIds].reverse().map((momentId) => ({
        momentId,
        kind: "restored" as const,
        receipt: { path: restoredPaths.get(momentId)!, restoredMomentId: `undo-${momentId}` },
      })),
    }),
  );
  window.dohcDesktop = {
    listRelayShares: async () => ({
      granted: [
        row({}),
        row({ grantId: "bob", recipientUserId: "user_bob", recipientEmail: "bob@example.com" }),
        row({
          grantId: "viewer",
          recipientUserId: "user_cy",
          recipientEmail: "cy@example.com",
          access: "view",
        }),
        row({
          grantId: "elsewhere",
          recipientUserId: "user_di",
          recipientEmail: "di@example.com",
          workspaceId: "other",
        }),
      ],
      received: [],
    }),
    listRelayShareLinks: async () => ({
      supportedLinkAccess: ["view", "comment", "edit"],
      links: [
        {
          shareId: "s",
          grantId: "grant-link",
          selector: { paths: ["trip"], versionId: null },
          access: "edit",
          status: "active",
        },
        {
          shareId: "s",
          grantId: "grant-view",
          selector: { paths: ["trip"], versionId: null },
          access: "view",
          status: "active",
        },
        {
          shareId: "s",
          grantId: "grant-ended",
          selector: { paths: ["notes"], versionId: null },
          access: "edit",
          status: "revoked",
        },
      ],
      independentGrants: [],
    }),
    stopAndRestore,
    pendingStopAndRestores: async () => recovered ?? [],
    onCollectionAutomationsChanged,
    undoStopAndRestore,
  } as unknown as typeof window.dohcDesktop;
  const release = vi.fn();
  const props = {
    onBeforeRestore: vi.fn(async () => release),
    onRestored: vi.fn(),
    onOpenFile: vi.fn(),
    onError:
      vi.fn<(fallback: string, error: unknown, retry: () => void, identity: string) => void>(),
    onSettled: vi.fn<(identity: string) => void>(),
  };
  let shell!: ReturnType<typeof useStopAndRestore>;
  function Shell() {
    shell = useStopAndRestore(WORKSPACE, {
      ready: recovered !== undefined,
      onError: props.onError,
    });
    const session = shell.session;
    return session ? (
      <StopAndRestoreDialog
        key={session.key}
        workspaceId={WORKSPACE}
        target={session.target}
        start={session.start}
        receipts={shell.receipts}
        onRetry={shell.retry}
        onClose={shell.close}
        {...props}
      />
    ) : null;
  }
  render(
    <WorkspaceSessionProvider workspaceId={WORKSPACE}>
      <Shell />
    </WorkspaceSessionProvider>,
  );
  if (recovered === undefined) act(() => shell.open(first));
  return { props, release, stopAndRestore, undoStopAndRestore, shell: () => shell };
}

it("recovers unfinished runs after relaunch and opens Try again from the Notice", async () => {
  const result: StopAndRestoreResult = {
    status: "restored",
    restored: [],
    review: [],
    runsUndone: 1,
    runsLeft: 0,
    keptFields: [],
    fieldsMissing: 0,
    runChangesKept: 0,
    wroteAutomations: true,
    sendsMessages: false,
    unfinished: { step: "runs", message: "Resolve the conflict." },
  };
  const f = fixture([new Error("Still blocked")], ANA, [
    { target: ANA.target, label: ANA.label, result, receipts: [], filesUndone: true },
  ]);
  await waitFor(() =>
    expect(f.props.onError).toHaveBeenCalledWith(
      "dohc has not finished undoing runs.",
      expect.any(Error),
      expect.any(Function),
      expect.any(String),
    ),
  );
  act(() => f.props.onError.mock.calls[0]![2]());
  expect(await screen.findByText("dohc has not finished undoing runs.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(f.undoStopAndRestore).not.toHaveBeenCalled();
});

afterEach(() => {
  cleanup();
  resetOrphanedDrafts();
  resetCollectionFieldWritesForTests();
  localStorage.clear();
  delete window.dohcDesktop;
});

it("stops the chosen person after one confirm, lists files to check with why, and undoes the restores", async () => {
  const f = fixture([
    {
      status: "restored",
      restored: [{ path: "trip/packing/collection.yaml", restoredMomentId: "back-1" }],
      review: [
        { path: "trip/packing/automations.yaml", reason: "changed-since" },
        { path: "trip/ideas/collection.yaml", reason: "folder-in-use" },
        {
          path: "trip/live.md",
          reason: "restore-refused",
          detail: "This action is unavailable for shared live files.",
        },
      ],
      runsUndone: 2,
      runsLeft: 0,
      keptFields: [
        { id: "record", recordId: 5, field: "Title", path: "trip/schedule" },
        { id: "document", recordId: null, field: "Title", path: "trip/packing/Tent.md" },
      ],
      fieldsMissing: 0,
      runChangesKept: 2,
      wroteAutomations: false,
      sendsMessages: false,
      unfinished: null,
    },
  ]);
  const person = await screen.findByRole("combobox", { name: "Who to stop" });
  expect([...(person as HTMLSelectElement).options].map((option) => option.text)).toEqual([
    "ana@example.com",
    "bob@example.com",
    "Edit link to trip",
  ]);
  expect(
    screen.getByText(
      "This removes Edit access for ana@example.com on this workspace. Share again to give it back.",
    ),
  ).toBeTruthy();

  fireEvent.click(screen.getByTestId("stop-and-restore-confirm"));
  expect(
    await screen.findByText("Stopped ana@example.com's access and restored 1 file."),
  ).toBeTruthy();
  expect(f.stopAndRestore).toHaveBeenCalledWith({
    workspaceId: WORKSPACE,
    target: { kind: "person", userId: "user_ana" },
    label: "ana@example.com",
    reviewPaths: [],
  });
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.props.onRestored).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Undid 2 runs of automations ana@example.com changed.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "trip/schedule" }));
  expect(f.props.onOpenFile).toHaveBeenLastCalledWith("trip/schedule/dataset.json");
  fireEvent.click(screen.getByRole("button", { name: "trip/packing/Tent.md" }));
  expect(f.props.onOpenFile).toHaveBeenLastCalledWith("trip/packing/Tent.md");
  fireEvent.click(screen.getByText("trip/packing/automations.yaml"));
  expect(f.props.onOpenFile).toHaveBeenCalledWith("trip/packing/automations.yaml");
  expect(screen.getByText("Changed after ana@example.com by another author.")).toBeTruthy();
  expect(screen.getByText("This Collection holds files someone else added.")).toBeTruthy();
  expect(screen.getByText("This action is unavailable for shared live files.")).toBeTruthy();

  fireEvent.click(screen.getByTestId("stop-and-restore-undo"));
  expect(
    await screen.findByText(
      "Put back 1 file as ana@example.com left them. Their access stays stopped.",
    ),
  ).toBeTruthy();
  expect(f.undoStopAndRestore).toHaveBeenCalledWith({
    workspaceId: WORKSPACE,
    target: ANA.target,
    reviewPaths: [],
    restoredMomentIds: ["back-1"],
  });
  expect(screen.queryByTestId("stop-and-restore-undo")).toBeNull();
});

it("lists Undo refusals and retries only the files not put back", async () => {
  const f = fixture([
    {
      status: "restored",
      restored: [
        { path: "docs/old.md", restoredMomentId: "old" },
        { path: "notes/middle.md", restoredMomentId: "middle" },
        { path: "docs/new.md", restoredMomentId: "new" },
      ],
      review: [],
      runsUndone: 0,
      runsLeft: 0,
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      unfinished: null,
    },
  ]);
  f.undoStopAndRestore.mockResolvedValueOnce({
    files: [
      {
        momentId: "new",
        kind: "restored",
        receipt: { path: "docs/new.md", restoredMomentId: "undo-new" },
      },
      {
        momentId: "middle",
        kind: "refused",
        detail: "This history moment is no longer available.",
      },
      {
        momentId: "old",
        kind: "restored",
        receipt: { path: "docs/old.md", restoredMomentId: "undo-old" },
      },
    ],
    errorMessage: null,
  });
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  fireEvent.click(await screen.findByTestId("stop-and-restore-undo"));
  expect(
    await screen.findByText(
      "Put back 2 files as ana@example.com left them. Their access stays stopped.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("This history moment is no longer available.")).toBeTruthy();
  expect(f.shell().receipts.get(WORKSPACE, ANA.target)).toEqual([
    { path: "notes/middle.md", restoredMomentId: "middle" },
  ]);
  fireEvent.click(screen.getByTestId("stop-and-restore-undo"));
  expect(
    await screen.findByText(
      "Put back 3 files as ana@example.com left them. Their access stays stopped.",
    ),
  ).toBeTruthy();
  expect(f.undoStopAndRestore).toHaveBeenLastCalledWith({
    workspaceId: WORKSPACE,
    target: ANA.target,
    reviewPaths: [],
    restoredMomentIds: ["middle"],
  });
  expect(f.shell().receipts.get(WORKSPACE, ANA.target)).toEqual([]);
  expect(screen.queryByText("This history moment is no longer available.")).toBeNull();
});

it("ends a whole Edit link, says it stops for everyone, and never claims its automations' effects are all undone", async () => {
  const f = fixture(
    [
      {
        status: "restored",
        restored: [{ path: "trip/packing/automations.yaml", restoredMomentId: "back-1" }],
        review: [{ path: "trip/packing/collection.yaml", reason: "changed-since" }],
        keptFields: [],
        fieldsMissing: 0,
        runsUndone: 1,
        runsLeft: 1,
        runChangesKept: 2,
        wroteAutomations: true,
        sendsMessages: true,
        unfinished: null,
      },
    ],
    LINK,
  );
  const who = await screen.findByRole("combobox", { name: "Who to stop" });
  expect((who as HTMLSelectElement).value).toBe("link:grant-link");
  expect(
    screen.getByText(
      "This stops Edit link to trip from working for everyone who has it, including people who opened it in dohc. Share again to give access back.",
    ),
  ).toBeTruthy();

  fireEvent.click(screen.getByTestId("stop-and-restore-confirm"));
  expect(await screen.findByText("Ended Edit link to trip and restored 1 file.")).toBeTruthy();
  expect(f.stopAndRestore).toHaveBeenCalledWith({
    workspaceId: WORKSPACE,
    target: { kind: "link", grantId: "grant-link" },
    label: "Edit link to trip",
    reviewPaths: [],
  });
  expect(
    screen.getByText("Undid 1 run of automations changed through Edit link to trip."),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "dohc could not undo 1 run of automations changed through Edit link to trip. Undo each from its Collection's run history.",
    ),
  ).toBeTruthy();
  expect(
    screen.getByText("Undo left 2 changes from those runs. Check each Collection's run history."),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "Messages and Notices from automations changed through Edit link to trip stay sent.",
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "Runs on your other computers are not undone here. Undo them from the run history on each computer.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("Changed after the link by another author.")).toBeTruthy();

  fireEvent.click(screen.getByTestId("stop-and-restore-undo"));
  expect(
    await screen.findByText(
      "Put back 1 file as Edit link to trip left them. The link stays ended.",
    ),
  ).toBeTruthy();
  expect(f.undoStopAndRestore).toHaveBeenCalledWith({
    workspaceId: WORKSPACE,
    target: LINK.target,
    reviewPaths: [],
    restoredMomentIds: ["back-1"],
  });
});
