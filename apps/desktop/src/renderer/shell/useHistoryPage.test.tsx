// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DohcDesktopBridge,
  EngineMomentRecord,
  ListHistoryPayload,
  ListHistoryResult,
  TimelineEntry,
} from "../../ipc/bridgeContract";
import type { HistoryCursor } from "@dohc/workspace-engine-client";
import { deferred, type Deferred } from "../../testing/deferred";
import { timelineCursor, timelinePage, type TimelinePage } from "../../testing/historyPageFixture";
import { useHistoryPage } from "./useHistoryPage";

let previousBridge: DohcDesktopBridge | undefined;
const listHistory = vi.fn<(payload: ListHistoryPayload) => Promise<ListHistoryResult>>();
let reads: Deferred<ListHistoryResult>[] = [];

beforeEach(() => {
  reads = [];
  listHistory.mockImplementation(() => {
    const read = deferred<ListHistoryResult>();
    reads.push(read);
    return read.promise;
  });
  previousBridge = window.dohcDesktop;
  window.dohcDesktop = { listHistory } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.dohcDesktop = previousBridge;
  vi.resetAllMocks();
});

function moment(id: string): EngineMomentRecord {
  return {
    id,
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: 100,
    operation: "write",
    origin: "local-file",
    momentOrder: 1,
    summary: id,
  };
}

const files = (...moments: EngineMomentRecord[]): TimelineEntry[] =>
  moments.map((entry) => ({ kind: "file", moment: entry }));

const cursorAt = (position: HistoryCursor | number) => timelineCursor(position, "ws-1");

function page(id: string, overrides: Partial<TimelinePage> = {}): TimelinePage {
  return timelinePage(files(moment(id)), { workspaceId: "ws-1", ...overrides });
}

// The shell's shared counter and readiness marker, as the hook sees them.
// `take` issues a token the way the shell does for a refresh or a version
// callback; only the hook's own pagination and cleanup increment otherwise.
function mount(options: { strict?: boolean; receivedShare?: boolean } = {}) {
  const issue = { current: 0 };
  const markReady = vi.fn();
  const view = renderHook(
    ({ ready }: { ready: () => void }) =>
      useHistoryPage(issue, "ws-1", ready, options.receivedShare),
    // The root option, not a wrapper: only a StrictMode root replays the
    // mount effects, which is what the lifetime test relies on.
    { initialProps: { ready: markReady }, reactStrictMode: options.strict === true },
  );
  const hook = () => view.result.current;
  return {
    issue,
    markReady,
    view,
    take: () => ++issue.current,
    hook,
    ids: () =>
      hook().page?.entries.map((entry) => (entry.kind === "file" ? entry.moment.id : entry.kind)),
    refresh: () => {
      let pending!: Promise<void>;
      act(() => {
        pending = hook().refresh(++issue.current);
      });
      return pending;
    },
    loadMore: () => {
      let pending!: Promise<void>;
      act(() => {
        pending = hook().loadMore();
      });
      return pending;
    },
    observeVersion: (versionId: string) => {
      let dropped!: boolean;
      act(() => {
        dropped = hook().observeVersion(++issue.current, versionId);
      });
      return dropped;
    },
  };
}

const fileMoment = (entry: TimelineEntry | undefined) =>
  entry?.kind === "file" ? entry.moment : undefined;

async function settle(read: Deferred<ListHistoryResult>, answer: ListHistoryResult) {
  await act(async () => {
    read.resolve(answer);
    await read.promise;
  });
}

async function committed(it0: ReturnType<typeof mount>, answer: ListHistoryResult) {
  const pending = it0.refresh();
  await settle(reads.at(-1)!, answer);
  await pending;
}

describe("history page ordering", () => {
  it("ignores a page that resolves after a newer one committed", async () => {
    const it0 = mount();
    const older = it0.refresh();
    const newer = it0.refresh();
    await settle(reads[1]!, page("newer"));
    await newer;
    expect(it0.ids()).toEqual(["newer"]);
    expect(it0.markReady).toHaveBeenCalledTimes(1);

    await settle(reads[0]!, page("older"));
    await older;
    expect(it0.ids()).toEqual(["newer"]);
    expect(it0.markReady).toHaveBeenCalledTimes(1);
  });

  it("drops a page that names another workspace", async () => {
    const it0 = mount();
    await committed(it0, page("other", { workspaceId: "ws-2" }));
    expect(it0.hook().page).toBeNull();
    expect(it0.markReady).not.toHaveBeenCalled();

    await committed(it0, page("first", { nextCursor: cursorAt(1) }));
    const loadMore = it0.loadMore();
    await settle(reads[2]!, page("other-earlier", { workspaceId: "ws-2" }));
    await loadMore;
    expect(it0.ids()).toEqual(["first"]);
    expect(it0.hook().loadingMore).toBe(false);
  });
});

describe("history page entries and sources", () => {
  it("keeps only file History for a received share", async () => {
    const it0 = mount({ receivedShare: true });
    const version: TimelineEntry = {
      kind: "version",
      version: { id: "draft", workspaceId: "ws-1", kind: "named", name: "Draft", createdAtMs: 95 },
    };
    const collection: TimelineEntry = {
      kind: "collection",
      datasetId: "00000000-0000-4000-8000-000000000001",
      name: "Budget",
      sortAtMs: 90,
      change: {
        revision: 2,
        operation: "addRow",
        callerReference: null,
        recordedAtMs: 90,
        approvedRevisionHash: "a".repeat(64),
        changesetBytes: 1,
        attachmentCount: 0,
      },
    };
    await committed(
      it0,
      timelinePage([...files(moment("shared")), version, collection], {
        workspaceId: "ws-1",
        unavailableSources: [{ datasetId: collection.datasetId, reason: "deadline" }],
        omittedSources: 2,
        completeness: "partial",
      }),
    );
    expect(it0.ids()).toEqual(["shared"]);
    expect(it0.hook().page).toMatchObject({ unavailableSources: [], omittedSources: 0 });
  });
});

const SHARED = { userId: "ben", label: "ben@test.example (via share link)" };

it("re-reads cached names and ignores a late naming answer after a workspace switch", async () => {
  let notify!: (event: { workspaceId: string }) => void;
  window.dohcDesktop!.onHistoryNamesChanged = (listener) => {
    notify = listener;
    return () => {};
  };
  const issue = { current: 0 };
  const ready = () => {};
  const view = renderHook(({ workspaceId }) => useHistoryPage(issue, workspaceId, ready), {
    initialProps: { workspaceId: "ws-1" },
  });
  let first!: Promise<void>;
  act(() => {
    first = view.result.current.refresh(++issue.current);
  });
  await settle(reads[0]!, page("old"));
  await first;
  act(() => notify({ workspaceId: "ws-1" }));
  expect(reads).toHaveLength(2);
  expect(listHistory.mock.calls[1]![0]).toEqual({ workspaceId: "ws-1", limit: 50 });
  await settle(
    reads[1]!,
    timelinePage(files({ ...moment("old"), namedAuthor: SHARED }), { workspaceId: "ws-1" }),
  );
  expect(fileMoment(view.result.current.page?.entries[0])?.namedAuthor?.label).toContain(
    "via share link",
  );
  act(() => notify({ workspaceId: "ws-1" }));
  const late = reads[2]!;
  view.rerender({ workspaceId: "ws-2" });
  let next!: Promise<void>;
  act(() => {
    next = view.result.current.refresh(++issue.current);
  });
  await settle(reads[3]!, page("new", { workspaceId: "ws-2" }));
  await next;
  await settle(late, page("late-old"));
  expect(view.result.current.page?.entries.map((entry) => fileMoment(entry)?.id)).toEqual(["new"]);
});
