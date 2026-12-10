// @vitest-environment jsdom
import {
  act,
  cleanup,
  render as renderBare,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNoticeOwner } from "../shell/useShellError";
import type { NoticeOwner, NoticeSink } from "../../notices/noticeOwner";
import { VersionsPage } from "./VersionsPage";
import { useWorkspaceVersions } from "./WorkspaceVersions";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="test">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

const bridgeMock = {
  listWorkspaceVersions: vi.fn(),
  listVersionLastChanges: vi.fn(),
  countWorkspaceVersionChanges: vi.fn(),
  countWorkspaceVersionConflicts: vi.fn(),
  switchWorkspaceVersion: vi.fn(),
  createWorkspaceVersion: vi.fn(),
  archiveWorkspaceVersion: vi.fn(),
  updateWorkspaceVersion: vi.fn(),
  resolveWorkspaceVersionConflict: vi.fn(),
};

const NOW = Date.UTC(2026, 10, 4, 12);
const HOUR = 3_600_000;
const MAIN = {
  id: "main",
  name: "Main",
  kind: "main" as const,
  createdAtMs: NOW - 90 * HOUR,
  canMergeIntoMain: false,
};
const DRAFT = {
  id: "draft",
  name: "Draft",
  kind: "named" as const,
  createdAtMs: NOW - 10 * HOUR,
  canMergeIntoMain: true,
  madeFromVersionId: "main",
};
const NESTED = {
  id: "nested",
  name: "Draft two",
  kind: "named" as const,
  createdAtMs: NOW - 2 * HOUR,
  canMergeIntoMain: false,
  madeFromVersionId: "draft",
};
const FRESH = {
  id: "fresh",
  name: "Fresh",
  kind: "named" as const,
  createdAtMs: NOW - 5 * HOUR,
  canMergeIntoMain: true,
  madeFromVersionId: "main",
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.listWorkspaceVersions.mockResolvedValue({
    versions: [MAIN, DRAFT, NESTED, FRESH],
    activeVersionId: "draft",
  });
  bridgeMock.listVersionLastChanges.mockResolvedValue({
    versions: [
      { versionId: "main", lastChange: { atMs: NOW - 3 * HOUR } },
      { versionId: "draft", lastChange: { atMs: NOW - HOUR, personName: "Ice" } },
      { versionId: "nested", lastChange: { atMs: NOW - 4 * HOUR } },
      { versionId: "fresh", lastChange: null },
    ],
  });
  bridgeMock.countWorkspaceVersionChanges.mockImplementation(
    async ({ versionId }: { versionId: string }) => ({
      count: versionId === "draft" ? 3 : versionId === "nested" ? 1 : 0,
    }),
  );
  bridgeMock.countWorkspaceVersionConflicts.mockResolvedValue({ versions: [], more: false });
  bridgeMock.switchWorkspaceVersion.mockResolvedValue({
    activeVersionId: "main",
    changedFileCount: 1,
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type OnError = NoticeSink["report"];

function Page(props: {
  workspaceId?: string;
  historyKey?: string;
  versionKey?: number;
  // Reads the versions again, as a change from another computer would.
  refreshKey?: number;
  dirty?: boolean;
  onOpenCompare?: (versionId: string) => void;
  onReviewConflicts?: () => void;
  onError?: OnError;
  onSettled?: (identity: string) => void;
  // The shell's own owner, in place of one that files to `onError` and `onSettled`.
  notices?: NoticeOwner;
  onVersionsError?: (message: string, cause: unknown) => void;
}) {
  const workspaceId = props.workspaceId ?? "ws-1";
  const versions = useWorkspaceVersions({
    workspaceId,
    enabled: true,
    ...(props.refreshKey === undefined ? {} : { refreshKey: props.refreshKey }),
    activeTabDirty: props.dirty ?? false,
    beginLineageOperation: async () => () => {},
    onWorkspaceStateChanged: () => {},
    onError: props.onVersionsError ?? (() => {}),
    clearError: () => {},
    onMergeNotice: () => {},
    onConflictError: () => {},
  });
  // One owner for each workspace, as the shell keeps one.
  const own = useNoticeOwner(workspaceId, {
    report: props.onError ?? (() => {}),
    clear: props.onSettled ?? (() => {}),
    file: () => {},
    clearKind: () => {},
  });
  return (
    <>
      <VersionsPage
        workspaceId={workspaceId}
        versions={versions}
        historyKey={props.historyKey ?? "0"}
        versionKey={props.versionKey ?? 0}
        onOpenCompare={props.onOpenCompare ?? (() => {})}
        onReviewConflicts={props.onReviewConflicts ?? (() => {})}
        notices={props.notices ?? own}
      />
      {versions.dialogs}
    </>
  );
}

function row(versionId: string): HTMLElement {
  const found = screen
    .getAllByTestId("versions-page-row")
    .find((element) => element.dataset.versionId === versionId);
  if (!found) throw new Error(`no row for ${versionId}`);
  return found;
}

const details = (versionId: string) =>
  Array.from(
    within(row(versionId))
      .getByTestId("versions-page-details")
      .querySelectorAll("[data-testid=versions-page-conflicts], .truncate > span"),
    (part) => part.textContent,
  ).join(" | ");

function filedRetry(onError: { mock: { calls: unknown[][] } }, call = 0): () => void {
  const retry = onError.mock.calls[call]?.[2];
  if (typeof retry !== "function") throw new Error("no Try again filed");
  return () => {
    retry();
  };
}

const filedIdentity = (onError: { mock: { calls: unknown[][] } }, call = 0) =>
  onError.mock.calls[call]?.[3];

describe("VersionsPage", () => {
  it("archives a version from its row, lists it under Archived, and restores it", async () => {
    const user = userEvent.setup();
    const archivedFresh = { ...FRESH, archivedAtMs: NOW };
    bridgeMock.archiveWorkspaceVersion.mockImplementation(
      async ({ archived }: { archived: boolean }) => {
        const versions = [MAIN, DRAFT, NESTED, archived ? archivedFresh : FRESH];
        bridgeMock.listWorkspaceVersions.mockResolvedValue({ versions, activeVersionId: "draft" });
      },
    );
    render(<Page />);
    await waitFor(() => expect(screen.getAllByTestId("versions-page-row")).toHaveLength(4));
    await user.click(within(row("fresh")).getByTestId("versions-page-archive"));
    expect(bridgeMock.archiveWorkspaceVersion).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      versionId: "fresh",
      archived: true,
    });
    await waitFor(() => expect(screen.getAllByTestId("versions-page-row")).toHaveLength(3));
    const archived = screen.getByTestId("versions-page-archived");
    expect(archived.querySelector("summary")?.textContent).toBe("Archived (1)");
    expect(archived.hasAttribute("open")).toBe(false);
    await user.click(within(archived).getByTestId("versions-page-restore"));
    expect(bridgeMock.archiveWorkspaceVersion).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      versionId: "fresh",
      archived: false,
    });
    await waitFor(() => expect(screen.getAllByTestId("versions-page-row")).toHaveLength(4));
    expect(screen.queryByTestId("versions-page-archived")).toBeNull();
  });

  it("says why an archive failed, with a Try again that archives again", async () => {
    const user = userEvent.setup();
    const onVersionsError = vi.fn();
    bridgeMock.archiveWorkspaceVersion.mockRejectedValue(new Error("engine gone"));
    render(<Page onVersionsError={onVersionsError} />);
    await waitFor(() => expect(screen.getAllByTestId("versions-page-row")).toHaveLength(4));
    await user.click(within(row("nested")).getByTestId("versions-page-archive"));
    await waitFor(() => expect(onVersionsError).toHaveBeenCalledOnce());
    expect(onVersionsError.mock.calls[0]![0]).toBe("engine gone");
    expect(filedIdentity(onVersionsError)).toBe("version-archive:ws-1:nested");
    filedRetry(onVersionsError)();
    await waitFor(() => expect(bridgeMock.archiveWorkspaceVersion).toHaveBeenCalledTimes(2));
  });

  it("asks to save first when the open file has changes, then switches from the row", async () => {
    const user = userEvent.setup();
    render(<Page dirty />);
    await waitFor(() => expect(screen.getAllByTestId("versions-page-row")).toHaveLength(4));
    await user.click(within(row("main")).getByTestId("versions-page-switch"));
    expect(bridgeMock.switchWorkspaceVersion).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("version-switch-save-continue"));
    await waitFor(() =>
      expect(bridgeMock.switchWorkspaceVersion).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "ws-1",
        versionId: "main",
      }),
    );
  });

  it("counts the files each merge left to decide, and opens the review", async () => {
    bridgeMock.countWorkspaceVersionConflicts.mockResolvedValueOnce({
      versions: [
        { versionId: "draft", count: 2 },
        { versionId: "fresh", count: 1 },
      ],
      more: false,
    });
    const onReviewConflicts = vi.fn();
    const user = userEvent.setup();
    render(<Page onReviewConflicts={onReviewConflicts} />);
    await waitFor(() =>
      expect(within(row("draft")).getByTestId("versions-page-conflicts").textContent).toBe(
        "2 to decide",
      ),
    );
    expect(within(row("fresh")).getByTestId("versions-page-conflicts").textContent).toBe(
      "1 to decide",
    );
    expect(bridgeMock.countWorkspaceVersionConflicts).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
    });
    expect(within(row("draft")).getByTestId("versions-page-details").firstElementChild).toBe(
      within(row("draft")).getByTestId("versions-page-conflicts"),
    );
    expect(details("draft").startsWith("2 to decide | Made from Main | ")).toBe(true);
    const actions = (versionId: string) =>
      within(row(versionId))
        .queryAllByRole("button")
        .map((button) => button.textContent);
    expect(actions("draft")).toEqual(["Compare", "Decide what to keep"]);
    expect(actions("fresh")).toEqual(["Switch", "Compare", "Archive", "Decide what to keep"]);
    expect(
      within(row("draft")).getByRole("button", {
        name: "Decide what to keep",
        description: "Draft",
      }),
    ).toBe(within(row("draft")).getByTestId("versions-page-decide"));
    await user.click(within(row("draft")).getByTestId("versions-page-decide"));
    expect(onReviewConflicts).toHaveBeenCalledOnce();
  });

  // Only the page's timers are fake, as above, so these tests use act alone.
  const fakePageTimers = () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
  };

  it("drops a read that gives up after the page shows another workspace", async () => {
    const stale = deferred<{ versions: unknown[] }>();
    bridgeMock.listVersionLastChanges.mockReturnValueOnce(stale.promise);
    const onError = vi.fn<OnError>();
    fakePageTimers();
    const { rerender } = render(<Page workspaceId="ws-1" onError={onError} />);
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(bridgeMock.listVersionLastChanges).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
    });
    rerender(<Page workspaceId="ws-2" onError={onError} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(bridgeMock.listVersionLastChanges).toHaveBeenLastCalledWith({ workspaceId: "ws-2" });
    expect(details("draft")).toContain("Changed 1h ago by Ice");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(onError).not.toHaveBeenCalled();
    expect(details("draft")).toContain("Changed 1h ago by Ice");
  });
});
