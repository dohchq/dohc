// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  CheckSharedViewAccessResult,
  RefreshSharedViewPayload,
  RefreshSharedViewResult,
  WorkspaceSummary,
} from "../ipc/bridgeContract";
import "./canvas/SharedCanvasList";
import { SharedWorkspaceView } from "./SharedWorkspaceView";

// A list on a received canvas is read through the owner's server, which gives this person and their
// agent 60 requests for each list, and two more each second. So the window asks only when it must.
vi.mock("./Titlebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./Titlebar")>()),
  Titlebar: () => <header />,
}));
vi.mock("./UpdateButton", () => ({
  useDesktopUpdate: () => ({ run: async () => undefined }),
  useUpdateFailureNotices: () => undefined,
  TitlebarUpdateButton: () => null,
}));

vi.mock("./shell/useCrashReport", () => ({
  useCrashReport: () => ({
    crashReport: null,
    onDismissCrashReport: () => undefined,
    onReadCrashReport: () => undefined,
  }),
}));
vi.mock("./shell/useKeptTyping", () => ({
  useKeptTyping: () => ({
    keptTyping: [],
    settled: true,
    failure: null,
    retry: () => undefined,
    dismiss: async () => undefined,
  }),
}));
vi.mock("./orphanedDrafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./orphanedDrafts")>()),
  loadLiveDraftRecovery: async () => undefined,
}));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const operation = (n: number, kind: "read" | "edit") => ({
  operationId: id(n),
  tableId: id(2),
  name: kind,
  label: kind,
  kind,
  access: "owner" as const,
  readOnly: kind === "read",
  fieldIds: [id(3)],
});
const stock: DatasetDescription = {
  datasetId: id(1),
  name: "Stock",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Stock",
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
    },
  ],
  operations: [operation(4, "read"), operation(5, "edit")],
};
const ID = "share-workspace";
const canvasId = id(9);
const folder = `canvas-${canvasId}`;
const reference = "S".repeat(43);
const share: WorkspaceSummary = {
  workspaceId: ID,
  rootPath: "C:/shares/plan",
  kind: "shared",
  mode: "local-first",
  shareView: {
    shareId: "share-1",
    recipientUserId: "user-2",
    granterEmail: "granter@dohc.test",
    sharerName: "Grace",
    access: "edit",
  },
};
const unchanged = {
  ok: true,
  status: "unchanged",
  changedPaths: 0,
  excludedPaths: [],
  unjournalablePaths: [],
  refusedOps: 0,
  refusedDetail: null,
} satisfies RefreshSharedViewResult;
const changed = { ...unchanged, status: "updated", changedPaths: 1 } as RefreshSharedViewResult;

// What the owner's server was asked about Stock.
let asked: string[] = [];
let catalogs = 0;
let granted: unknown[] = [];
let level: NonNullable<CheckSharedViewAccessResult["access"]> = "edit";
let relayStatesMore = false;
let refuseList = false;
let connected = true;
let ended = false;
const cloudListeners = new Set<(event: { phase: "changing" | "ready" }) => void>();
const cloudChanged = (event: { phase: "changing" | "ready" }) => {
  for (const listener of cloudListeners) listener(event);
};
let slowRead: Promise<void> | null = null;
let slowRefresh: Promise<RefreshSharedViewResult> | null = null;
// The record as the owner last saved it.
let ownersName = "Lanterns";
const shown: string[] = [];
let copyChanged: (event: { workspaceId: string; datasetId?: string }) => void = () => undefined;
let refresh: () => RefreshSharedViewResult = () => unchanged;
let news: ((result: RefreshSharedViewResult) => void) | null = null;
let recordsChanged: (event: { workspaceId: string; datasetId: string }) => void = () => undefined;
const answers: Record<string, (input: never) => unknown> = {
  openWorkspace: async () => ({}),
  listWorkspaceFiles: async () => ({
    files: [{ path: "Notes.md" }, { path: `${folder}/canvas.dohc.json` }],
    visibility: { status: "ready", rules: [] },
  }),
  readWorkspaceText: async () => ({
    text: JSON.stringify({
      version: 1,
      id: canvasId,
      title: "Fair",
      channelName: "Fair room",
      roomId: "room-1",
      cards: [{ id: id(8), reference, z: 1, bounds: { x: 0, y: 0, width: 600, height: 400 } }],
    }),
    truncated: false,
    contentHash: "h1",
  }),
  describeWorkReferences: async () => ({
    links: [{ reference, open: { to: "data", datasetId: id(1), tableId: id(2) } }],
  }),
  dataset: async (input: { action: string; datasetId?: string }) => {
    if (input.action === "list") {
      catalogs += 1;
      // Only the list of Collections says where each one's file is.
      const datasets = granted.map((list) => ({
        ...(list as object),
        datasetAddressStatus: "missing",
      }));
      return { kind: "list", datasets, nextCursor: null };
    }
    asked.push(input.action);
    if (refuseList) throw new Error("The server is busy.");
    if (input.action === "describe")
      return { kind: "description", dataset: granted[0] ?? { ...stock, datasetPath: null } };
    await slowRead;
    shown.push(ownersName);
    return {
      kind: "invoked",
      result: { rows: [{ id: 1, version: 1, values: { [id(3)]: ownersName } }], nextCursor: null },
      revision: 1,
      replayed: false,
    };
  },
  cloudStatus: async () => ({ connected }),
  checkSharedViewAccess: async () => ({
    status: ended ? "ended" : "current",
    access: level,
    ...(relayStatesMore ? { relayStatesMore: true } : {}),
  }),
  sharedRoom: async () => ({ room: null }),
  refreshSharedView: ({ trigger }: RefreshSharedViewPayload) =>
    trigger === "manual"
      ? (slowRefresh ?? Promise.resolve(refresh()))
      : new Promise<RefreshSharedViewResult>((answer) => (news = answer)),
  onCollectionRecordsChanged: (listener: typeof recordsChanged) => {
    recordsChanged = listener;
    return () => undefined;
  },
  onCloudSessionChanged: (listener: typeof cloudChanged) => {
    cloudListeners.add(listener);
    return () => cloudListeners.delete(listener);
  },
  onCollectionCopyChanged: (listener: typeof copyChanged) => {
    copyChanged = listener;
    return () => undefined;
  },
  getWorkspaceSettings: async () => ({
    settings: { privacy: { confirmExternalLinks: false } },
    source: "default",
  }),
};

function Window() {
  const [workspace, setWorkspace] = useState(share);
  return (
    <SharedWorkspaceView
      workspace={workspace}
      workspaces={[workspace]}
      refreshWorkspaceRegistry={async () => {
        const next = { ...share, shareView: { ...share.shareView!, access: level } };
        setWorkspace((shown) => (shown.shareView!.access === level ? shown : next));
        return [next];
      }}
    />
  );
}
// In small steps, since React runs its effects between them.
async function pass(ms: number) {
  for (let at = 0; at < ms; at += 50)
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
}
// The owner's server tells the window's waiting pull this.
async function tell(result: RefreshSharedViewResult) {
  const answer = news!;
  news = null;
  answer(result);
  await pass(1_500);
}
const pressRefresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  asked = [];
  catalogs = 0;
  granted = [{ ...stock, datasetPath: null }];
  level = "edit";
  relayStatesMore = refuseList = false;
  connected = true;
  ended = false;
  cloudListeners.clear();
  slowRead = slowRefresh = null;
  ownersName = "Lanterns";
  shown.length = 0;
  refresh = () => unchanged;
  window.dohcDesktop = new Proxy(
    {},
    {
      get: (_target, name: string) =>
        name === "platform"
          ? "win32"
          : (answers[name] ??
            (name.startsWith("on") ? () => () => undefined : async () => undefined)),
    },
  ) as typeof window.dohcDesktop;
  render(<Window />);
  await vi.waitFor(() => expect(asked).toContain("invoke"), { timeout: 8_000 });
  await pass(1_500);
  // Opening the list reads what it holds, then its records.
  expect(asked).toEqual(["describe", "invoke"]);
  asked = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.dohcDesktop;
});

it("asks nothing about a list when other files change, a Room message comes or access stands", async () => {
  for (let change = 0; change < 5; change++) await tell({ ...changed, held: true } as never);
  expect(asked, "five file changes").toEqual([]);
  await tell({ ...unchanged, probed: true, held: true } as never);
  await tell({ ...unchanged, probed: true, held: true, askRoom: true } as never);
  expect(asked, "Room news").toEqual([]);
  fireEvent.focus(window);
  await tell({ ...unchanged, probed: true, levelChanged: true } as never);
  expect(asked, "an unchanged level").toEqual([]);
  // The list of Collections has a budget of its own, and files that change ask for it no faster than before.
  expect(catalogs).toBe(2);
});

it("reads a list once for a changed level, whatever else tells of it", async () => {
  level = "view";
  relayStatesMore = true;
  refresh = () => changed;
  recordsChanged({ workspaceId: ID, datasetId: id(1) });
  pressRefresh();
  await tell({ ...unchanged, probed: true, levelChanged: true } as never);
  await pass(3_000);
  expect(asked).toEqual(["describe", "invoke"]);
});

it("reads a list once for a changed level that the list of Collections then tells of too", async () => {
  await tell({ ...changed, held: true } as never);
  await pass(30_000);
  asked = [];
  level = "comment";
  granted = [{ ...stock, operations: [operation(4, "read")], datasetPath: null }];
  await tell({ ...unchanged, probed: true, levelChanged: true } as never);
  // The list's own answer came under the new access.
  act(() => copyChanged({ workspaceId: ID }));
  await pass(3_000);
  expect(asked).toEqual(["describe", "invoke"]);
});

it("reads a list once when a slow Refresh follows a changed level", async () => {
  level = "comment";
  let answer!: (result: RefreshSharedViewResult) => void;
  slowRefresh = new Promise((resolve) => (answer = resolve));
  news!({ ...unchanged, probed: true, levelChanged: true } as never);
  await pass(50);
  pressRefresh();
  await pass(1_500);
  answer(changed);
  await pass(2_000);
  expect(asked).toEqual(["describe", "invoke"]);
});

it("reads a list once for a Refresh that also brings files", async () => {
  refresh = () => changed;
  pressRefresh();
  await pass(3_000);
  expect(asked).toEqual(["describe", "invoke"]);
});

it("reads a new list again when the list of Collections, read later, says it gives something else", async () => {
  cleanup();
  granted = [];
  render(<Window />);
  await pass(3_000);
  asked = [];
  // The same as the list read itself.
  granted = [{ ...stock, datasetPath: null }];
  await tell({ ...changed, held: true } as never);
  await pass(31_000);
  expect(asked.filter((action) => action === "describe")).toEqual([]);

  cleanup();
  granted = [];
  render(<Window />);
  await pass(3_000);
  asked = [];
  granted = [{ ...stock, revision: 2, revisionSha256: "b".repeat(64), datasetPath: null }];
  await tell({ ...changed, held: true } as never);
  await pass(31_000);
  expect(asked.filter((action) => action === "describe")).toHaveLength(1);
}, 30_000);

it("reads only the records after changes made here, once for several at once", async () => {
  for (let change = 0; change < 3; change++) recordsChanged({ workspaceId: ID, datasetId: id(1) });
  await pass(3_000);
  expect(asked).toEqual(["invoke"]);
});

it("reads a list again when files changing show the owner changed what it gives, or it couldn't be shown", async () => {
  // The first change looks at once, and the next 30 s after it.
  await tell({ ...changed, held: true } as never);
  expect(asked).toEqual([]);
  granted = [];
  refuseList = true;
  await tell({ ...changed, held: true } as never);
  await pass(29_000);
  expect(asked.filter((action) => action === "describe")).toHaveLength(1);
  expect(screen.getByText("This list can't be shown.")).toBeTruthy();
  refuseList = false;
  asked = [];
  await tell({ ...changed, held: true } as never);
  await pass(30_000);
  expect(asked).toEqual(["describe", "invoke"]);
});

const visibility = (state: "visible" | "hidden") => {
  const spy = vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  onTestFinished(() => spy.mockRestore());
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};

it("shows the owner's edit within about 30 s, for one request each time and at most two a minute", async () => {
  ownersName = "Paper lanterns";
  await pass(33_000);
  expect(shown).toEqual(["Lanterns", "Paper lanterns"]);
  expect(asked).toEqual(["invoke"]);
  await pass(300_000);
  expect(new Set(asked)).toEqual(new Set(["invoke"]));
  expect(asked.length).toBeGreaterThanOrEqual(9);
  expect(asked.length).toBeLessThanOrEqual(11);
}, 30_000);

it("counts any read of the page toward the 30 s", async () => {
  await pass(20_000);
  pressRefresh();
  await pass(25_000);
  expect(asked).toEqual(["describe", "invoke"]);
  await pass(8_000);
  expect(asked).toEqual(["describe", "invoke", "invoke"]);
});

it("reads nothing while hidden, and once when it shows again after 30 s", async () => {
  visibility("hidden");
  await pass(90_000);
  expect(asked).toEqual([]);
  visibility("visible");
  await pass(4_000);
  expect(asked).toEqual(["invoke"]);
  // Hidden and shown again soon, it has nothing to catch up on.
  visibility("hidden");
  await pass(5_000);
  visibility("visible");
  await pass(5_000);
  expect(asked).toEqual(["invoke"]);
});

it("reads nothing once access ended or the person signed out", async () => {
  connected = false;
  act(() => cloudChanged({ phase: "ready" }));
  await pass(1_000);
  asked = [];
  await pass(70_000);
  expect(asked, "signed out").toEqual([]);
  connected = true;
  act(() => cloudChanged({ phase: "ready" }));
  await pass(40_000);
  expect(asked, "signed in again").toEqual(["describe", "invoke", "invoke"]);
  asked = [];
  ended = true;
  fireEvent.focus(window);
  await tell({ ...unchanged, probed: true, levelChanged: true } as never);
  await pass(1_000);
  asked = [];
  await pass(70_000);
  expect(asked, "ended").toEqual([]);
});

it("waits for a read that is running and for an open cell editor", async () => {
  let answer!: () => void;
  slowRead = new Promise((resolve) => (answer = resolve));
  await pass(33_000);
  expect(asked).toEqual(["invoke"]);
  await pass(60_000);
  expect(asked).toEqual(["invoke"]);
  answer();
  slowRead = null;
  await pass(3_000);
  expect(asked).toEqual(["invoke", "invoke"]);
  // An editor holds its cell in place, so the records don't move under it.
  const editor = document.createElement("fieldset");
  editor.setAttribute("data-cell-editor", "");
  screen.getByRole("grid").append(editor);
  await pass(60_000);
  expect(asked).toEqual(["invoke", "invoke"]);
  editor.remove();
  await pass(3_000);
  expect(asked).toEqual(["invoke", "invoke", "invoke"]);
});

it("reads the description too once an answer shows the list's rules or access changed", async () => {
  await tell({ ...changed, held: true } as never);
  granted = [{ ...stock, revision: 2, datasetPath: null }];
  await pass(33_000);
  expect(asked).toEqual(["invoke"]);
  // Main tells the window that the answer came under another grant.
  act(() => copyChanged({ workspaceId: ID }));
  await pass(1_000);
  expect(asked).toEqual(["invoke", "describe", "invoke"]);
});
