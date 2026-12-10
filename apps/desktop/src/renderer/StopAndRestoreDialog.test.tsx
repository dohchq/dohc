// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  PendingStopAndRestoresResult,
  StopAndRestoreResult,
  UndoStopAndRestorePayload,
  UndoStopAndRestoreResult,
} from "../ipc/bridgeContract";
import { StopAndRestoreDialog, useStopAndRestore } from "./StopAndRestoreDialog";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetCollectionFieldWritesForTests } from "./collections/recordFieldWrites";

const WORKSPACE = "workspace";
const ANA = {
  target: { kind: "person", userId: "user_ana" },
  label: "ana@example.com (Edit)",
} as const;
const LINK = { target: { kind: "link", grantId: "grant-link" }, label: "Edit link" } as const;
const onCollectionAutomationsChanged = () => () => undefined;

it("recovers saved totals once and preserves a newer in-memory outcome across workspace switches", async () => {
  const result: Extract<StopAndRestoreResult, { status: "restored" }> = {
    status: "restored",
    restored: [],
    review: [],
    runsUndone: 2,
    runsLeft: 0,
    keptFields: [],
    fieldsMissing: 0,
    runChangesKept: 0,
    wroteAutomations: true,
    sendsMessages: false,
    unfinished: { step: "runs", message: "Conflict" },
  };
  const pending = vi.fn(async () => [
    { target: ANA.target, label: ANA.label, result, receipts: [], filesUndone: false },
  ]);
  window.dohcDesktop = {
    pendingStopAndRestores: pending,
    onCollectionAutomationsChanged,
  } as unknown as typeof window.dohcDesktop;
  const onError = vi.fn();
  const h = renderHook(
    ({ workspaceId, ready }) => useStopAndRestore(workspaceId, { ready, onError }),
    { initialProps: { workspaceId: WORKSPACE, ready: true } },
  );
  await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  act(() =>
    h.result.current.receipts.show(WORKSPACE, ANA.target, {
      result: { ...result, runsUndone: 3 },
      undone: true,
    }),
  );
  h.rerender({ workspaceId: "other", ready: false });
  h.rerender({ workspaceId: WORKSPACE, ready: true });
  await waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(h.result.current.receipts.runs(WORKSPACE, ANA.target).runsUndone).toBe(2);
  expect(h.result.current.receipts.shown(WORKSPACE, ANA.target)?.result.runsUndone).toBe(3);
});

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
    onOpenCollection: vi.fn(),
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
  render(<Shell />);
  if (recovered === undefined) act(() => shell.open(first));
  return { props, release, stopAndRestore, undoStopAndRestore, shell: () => shell };
}

it("reports a synced deletion refusal while keeping successful Stop files undoable", async () => {
  const words =
    "Bringing it back could stop sync. Copy its text from its History into a file with a new name.";
  const f = fixture([
    {
      status: "restored",
      restored: [{ path: "ok.md", restoredMomentId: "ok" }],
      review: [
        { path: "trip.md", reason: "restore-refused", detail: words, refusal: "synced-deletion" },
      ],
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
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  await screen.findByText(/Bringing it back could stop sync\./);
  expect(f.props.onError).toHaveBeenCalledWith(
    words,
    expect.objectContaining({ path: "trip.md", restore: true }),
    null,
    expect.stringContaining("trip.md"),
  );
  fireEvent.click(screen.getByTestId("stop-and-restore-undo"));
  await waitFor(() => expect(f.undoStopAndRestore).toHaveBeenCalled());
  expect(f.undoStopAndRestore.mock.calls[0]![0].restoredMomentIds).toEqual(["ok"]);
});

it("reports a synced deletion refusal in Undo and retains only the refused receipt", async () => {
  const words =
    "Bringing it back could stop sync. Copy its text from its History into a file with a new name.";
  const f = fixture([
    {
      status: "restored",
      restored: [
        { path: "trip.md", restoredMomentId: "trip" },
        { path: "ok.md", restoredMomentId: "ok" },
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
    errorMessage: null,
    files: [
      { kind: "refused", momentId: "trip", detail: words, refusal: "synced-deletion" },
      { kind: "restored", momentId: "ok", receipt: { path: "ok.md", restoredMomentId: "undo-ok" } },
    ],
  });
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  fireEvent.click(await screen.findByTestId("stop-and-restore-undo"));
  await screen.findByText(/Bringing it back could stop sync\./);
  expect(f.props.onError).toHaveBeenCalledWith(
    words,
    expect.objectContaining({ path: "trip.md", restore: true }),
    null,
    expect.stringContaining("trip.md"),
  );
  expect(
    f
      .shell()
      .receipts.get(WORKSPACE, ANA.target)
      .map((file) => file.restoredMomentId),
  ).toEqual(["trip"]);
});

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

it("undoes intended files even when the first receipt batch was not saved, and lists recovered files", async () => {
  const f = fixture([
    {
      status: "restored",
      restored: [],
      review: [],
      runsUndone: 0,
      runsLeft: 0,
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      canUndoFiles: true,
      unfinished: { step: "files", message: "Barrier failed" },
    },
  ]);
  f.undoStopAndRestore.mockResolvedValueOnce({
    errorMessage: null,
    recovered: [{ path: "trip/unconfirmed.txt", restoredMomentId: "unconfirmed" }],
    files: [
      {
        kind: "restored",
        momentId: "unconfirmed",
        receipt: { path: "trip/unconfirmed.txt", restoredMomentId: "undo-unconfirmed" },
      },
    ],
  });
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  fireEvent.click(await screen.findByTestId("stop-and-restore-undo"));
  await waitFor(() =>
    expect(f.undoStopAndRestore).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      target: ANA.target,
      reviewPaths: [],
      restoredMomentIds: [],
    }),
  );
  await waitFor(() =>
    expect(f.shell().receipts.shown(WORKSPACE, ANA.target)?.result.restored).toEqual([
      { path: "trip/unconfirmed.txt", restoredMomentId: "unconfirmed" },
    ]),
  );
});

it("does not offer Undo when reading the changes failed before any file intent", async () => {
  const f = fixture([
    {
      status: "restored",
      restored: [],
      review: [],
      runsUndone: 0,
      runsLeft: 0,
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      unfinished: { step: "files", message: "Could not read their changes." },
    },
  ]);
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByTestId("stop-and-restore-undo")).toBeNull();
  expect(f.undoStopAndRestore).not.toHaveBeenCalled();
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
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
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

it("keeps partial Undo outcomes on an unexpected error and retries only remaining receipts", async () => {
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
    ],
    errorMessage: "The workspace engine is not running.",
  });
  fireEvent.click(await screen.findByTestId("stop-and-restore-confirm"));
  fireEvent.click(await screen.findByTestId("stop-and-restore-undo"));
  expect(
    await screen.findByText(
      "Put back 1 file as ana@example.com left them. Their access stays stopped.",
    ),
  ).toBeTruthy();
  expect(f.shell().receipts.get(WORKSPACE, ANA.target)).toEqual([
    { path: "docs/old.md", restoredMomentId: "old" },
    { path: "notes/middle.md", restoredMomentId: "middle" },
  ]);
  expect(f.props.onError).toHaveBeenCalledTimes(1);
  const [fallback, error, retry, identity] = f.props.onError.mock.calls[0]!;
  expect(fallback).toBe("dohc could not undo the restore.");
  expect((error as Error).message).toBe("The workspace engine is not running.");
  expect(f.props.onSettled.mock.calls).toEqual([[identity]]);
  act(() => f.shell().close());
  act(() => retry());
  expect(
    await screen.findByText(
      "Put back 3 files as ana@example.com left them. Their access stays stopped.",
    ),
  ).toBeTruthy();
  expect(f.undoStopAndRestore.mock.calls).toEqual([
    [
      {
        workspaceId: WORKSPACE,
        target: ANA.target,
        reviewPaths: [],
        restoredMomentIds: ["old", "middle", "new"],
      },
    ],
    [
      {
        workspaceId: WORKSPACE,
        target: ANA.target,
        reviewPaths: [],
        restoredMomentIds: ["old", "middle"],
      },
    ],
  ]);
  expect(f.shell().receipts.get(WORKSPACE, ANA.target)).toEqual([]);
  expect(f.props.onSettled.mock.calls).toEqual([[identity], [identity]]);
  expect(screen.queryByTestId("stop-and-restore-undo")).toBeNull();
});

it("reports failures through the shell, and a Try again after closing opens the dialog again with Undo for every file", async () => {
  const f = fixture([
    {
      status: "restored",
      restored: [{ path: "trip/packing/automations.yaml", restoredMomentId: "back-1" }],
      review: [],
      runsUndone: 0,
      runsLeft: 0,
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      unfinished: { step: "files", message: "The workspace engine is not running." },
    },
    new Error("dohc could not reach the relay."),
    {
      status: "restored",
      restored: [{ path: "trip/packing/collection.yaml", restoredMomentId: "back-2" }],
      review: [],
      runsUndone: 1,
      runsLeft: 0,
      keptFields: [],
      fieldsMissing: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      unfinished: null,
    },
  ]);
  await screen.findByRole("combobox", { name: "Who to stop" });
  fireEvent.click(screen.getByTestId("stop-and-restore-confirm"));
  expect(
    await screen.findByText("Stopped ana@example.com's access and restored 1 file."),
  ).toBeTruthy();
  expect(screen.getByText("dohc has not finished restoring files.")).toBeTruthy();
  const [fallback, error] = f.props.onError.mock.calls[0]!;
  expect(fallback).toBe(
    "Stopped ana@example.com's access. dohc has not finished restoring their changes.",
  );
  expect((error as Error).message).toBe("The workspace engine is not running.");
  expect(screen.queryByRole("alert")).toBeNull();

  fireEvent.click(screen.getByText("Close"));
  expect(screen.queryByTestId("stop-and-restore-dialog")).toBeNull();
  act(() => f.props.onError.mock.calls[0]![2]());
  await waitFor(() => expect(f.props.onError).toHaveBeenCalledTimes(2));
  expect(f.props.onError.mock.calls[1]![0]).toBe(
    "Stopped ana@example.com's access. dohc has not finished restoring their changes.",
  );
  expect((f.props.onError.mock.calls[1]![1] as Error).message).toBe(
    "dohc could not reach the relay.",
  );
  expect(
    await screen.findByText("Stopped ana@example.com's access and restored 1 file."),
  ).toBeTruthy();
  expect(screen.getByTestId("stop-and-restore-undo")).toBeTruthy();

  act(() => f.props.onError.mock.calls[1]![2]());
  expect(
    await screen.findByText("Stopped ana@example.com's access and restored 2 files."),
  ).toBeTruthy();
  fireEvent.click(screen.getByTestId("stop-and-restore-undo"));
  await waitFor(() =>
    expect(f.undoStopAndRestore).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      target: ANA.target,
      reviewPaths: [],
      restoredMomentIds: ["back-1", "back-2"],
    }),
  );
  expect(f.shell().receipts.get(WORKSPACE, ANA.target)).toEqual([]);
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

it("never shows runs it did not finish undoing as done, and tries again from the dialog", async () => {
  const none = {
    review: [],
    runsLeft: 0,
    keptFields: [],
    fieldsMissing: 0,
    runChangesKept: 0,
    wroteAutomations: true,
    sendsMessages: false,
  };
  const sync =
    "dohc could not sync this workspace with your server, so it stopped undoing runs part way. Try again.";
  const f = fixture([
    {
      status: "restored",
      restored: [{ path: "trip/packing/automations.yaml", restoredMomentId: "back-1" }],
      ...none,
      runsUndone: 0,
      unfinished: { step: "runs", message: sync },
    },
    {
      status: "restored",
      restored: [],
      ...none,
      runsUndone: 1,
      unfinished: { step: "runs", message: sync },
    },
    { status: "restored", restored: [], ...none, runsUndone: 1, unfinished: null },
  ]);
  await screen.findByRole("combobox", { name: "Who to stop" });
  fireEvent.click(screen.getByTestId("stop-and-restore-confirm"));
  expect(
    await screen.findByText("Stopped ana@example.com's access and restored 1 file."),
  ).toBeTruthy();
  expect(
    screen.getByText("dohc has not finished undoing runs of automations ana@example.com changed."),
  ).toBeTruthy();
  expect(screen.getByTestId("stop-and-restore-outcome").textContent).not.toMatch(/Undid/);
  const [fallback, error, retry] = f.props.onError.mock.calls[0]!;
  expect(fallback).toBe(
    "Stopped ana@example.com's access. dohc has not finished undoing runs of automations they changed.",
  );
  expect((error as Error).message).toBe(sync);
  expect(typeof retry).toBe("function");

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByText("Undid 1 run of automations ana@example.com changed."),
  ).toBeTruthy();
  expect(screen.getByText("dohc has not finished undoing runs.")).toBeTruthy();
  expect(screen.getByText("Stopped ana@example.com's access and restored 1 file.")).toBeTruthy();
  expect(f.props.onError).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByText("Undid 2 runs of automations ana@example.com changed."),
  ).toBeTruthy();
  expect(screen.getByTestId("stop-and-restore-outcome").textContent).not.toMatch(/not finished/);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByTestId("stop-and-restore-undo")).toBeTruthy();
  expect(f.props.onError).toHaveBeenCalledTimes(2);
  const identity = f.props.onError.mock.calls[0]![3];
  expect(f.props.onError.mock.calls[1]![3]).toBe(identity);
  expect(f.props.onSettled).toHaveBeenCalledWith(identity);
});
