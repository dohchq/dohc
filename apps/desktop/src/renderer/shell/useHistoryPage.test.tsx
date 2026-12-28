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
import { deferred, type Deferred } from "../../testing/deferred";
import { timelinePage } from "../../testing/historyPageFixture";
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

// The shell's shared counter, as the hook sees it.
function mount() {
  const issue = { current: 0 };
  const markReady = vi.fn();
  const view = renderHook(() => useHistoryPage(issue, "ws-1", markReady));
  const hook = () => view.result.current;
  return {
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
  };
}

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

describe("history page entries and sources", () => {
  it("keeps file, version and Collection entries and partial source details in Home History", async () => {
    const history = mount();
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
      history,
      timelinePage([...files(moment("edit")), version, collection], {
        workspaceId: "ws-1",
        unavailableSources: [{ datasetId: collection.datasetId, reason: "deadline" }],
        omittedSources: 2,
        completeness: "partial",
      }),
    );
    expect(history.ids()).toEqual(["edit", "version", "collection"]);
    expect(history.hook().page).toMatchObject({
      unavailableSources: [{ datasetId: collection.datasetId, reason: "deadline" }],
      omittedSources: 2,
    });
  });
});
