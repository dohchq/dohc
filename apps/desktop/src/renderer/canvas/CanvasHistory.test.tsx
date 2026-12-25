// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EngineMomentRecord,
  ListHistoryPayload,
  ListHistoryResult,
  TimelineEntry,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { historyCursor, timelineCursor, timelinePage } from "../../testing/historyPageFixture";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasHistory } from "./CanvasHistory";
import type { CanvasContext } from "./types";

const listHistory = vi.hoisted(() =>
  vi.fn<(input: ListHistoryPayload) => Promise<ListHistoryResult>>(),
);
const preparePrivateAsk = vi.hoisted(() => vi.fn());
const askPrivately = vi.hoisted(() => vi.fn());
const stopPrivateAsk = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => ({
  session: new Set<() => void>(),
  activity: new Set<(event: WorkspaceActivityEvent) => void>(),
  names: new Set<(event: { workspaceId: string }) => void>(),
}));
vi.mock("../bridge", () => ({
  bridge: () => ({
    listHistory,
    preparePrivateAsk,
    askPrivately,
    stopPrivateAsk,
    onCloudSessionChanged: (listener: () => void) => {
      listeners.session.add(listener);
      return () => listeners.session.delete(listener);
    },
    platform: "linux",
    onWorkspaceActivity: (listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.activity.add(listener);
      return () => listeners.activity.delete(listener);
    },
    onHistoryNamesChanged: (listener: (event: { workspaceId: string }) => void) => {
      listeners.names.add(listener);
      return () => listeners.names.delete(listener);
    },
  }),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listHistory.mockReset();
  vi.clearAllMocks();
});
const activity = (event: WorkspaceActivityEvent) =>
  act(() => listeners.activity.forEach((listener) => listener(event)));
// Lets the activity coalescer's trailing edge fire, then the read settle.
const settle = () => act(() => vi.advanceTimersByTimeAsync(2_000));

const folder = "canvas-b537f412-cb5f-483c-a3be-01fc7308c54e";
const source = folder + "/fair/flyer.pdf";
function setup(lists?: { id: string; name: string; open(): void }[]) {
  const open = vi.fn();
  function panel(path: string, pending = false, offered = lists) {
    const ctx: CanvasContext = {
      workspaceId: "workspace",
      title: "Print fair",
      folder: path,
      channel: {} as CanvasContext["channel"],
      files: [
        source,
        folder + "/canvas.dohc.json",
        folder + "/canvas.background.html",
        folder + "/removed.doc",
        folder + "/private.txt",
      ].map((path) => ({ kind: "file", path })),
      folders: [],
      settings: null,
      revision: 0,
      open,
      refresh: vi.fn(),
      report: vi.fn(),
      refuseAdd: vi.fn(),
      notice: vi.fn(),
      openSettings: vi.fn(),
    };
    return (
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <CanvasHistory
          lists={offered}
          listsPending={pending}
          ctx={ctx}
          close={vi.fn()}
          openHomeHistory={vi.fn()}
        />
      </WorkspaceSessionProvider>
    );
  }
  const view = render(panel(folder));
  return {
    ...view,
    open,
    switchCanvas: () => view.rerender(panel("canvas-two")),
    sources: (pending: boolean, offered = lists) => view.rerender(panel(folder, pending, offered)),
  };
}
function file(path: string, overrides: Partial<EngineMomentRecord> = {}): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id: "generated-" + path,
      path,
      origin: "api",
      operation: "write",
      versionId: "main",
      momentOrder: 1,
      recordedAtMs: Date.parse("2026-12-01T09:18:00Z"),
      personAuthorName: "Mia",
      summary: "Saved " + path,
      correlationId: "internal-key",
      ...overrides,
    },
  };
}

it("shows this folder's actual changes, opens only listed current files and pages with the original scope", async () => {
  const cursor = timelineCursor({ ...historyCursor(3), pathPrefix: folder });
  listHistory
    .mockResolvedValueOnce(
      timelinePage(
        [
          file(folder + "/canvas.dohc.json"),
          file(folder + "/canvas.background.html"),
          file(folder + "-other/offsite.txt"),
          file(source, { personAuthorName: undefined, agentAuthorName: "Nova" }),
          file(folder + "/removed.doc", { operation: "delete" }),
          file(folder + "/private.txt", { protected: true }),
          file(folder + "/old.txt", { operation: "rename" }),
          file(folder + "/order.md", {
            personAuthorName: undefined,
            automationAuthor: { name: "Finish", collection: "Orders", person: "ana@example.com" },
          }),
        ],
        { nextCursor: cursor },
      ),
    )
    .mockResolvedValueOnce(
      timelinePage([
        file(folder + "/earlier.md", {
          publicAuthor: { kind: "public", principalId: "public_confidential", grantId: "secret" },
        }),
      ]),
    );
  const { container, open } = setup();
  await screen.findByText("Layout saved");
  expect(screen.getByText("Background saved")).toBeTruthy();
  expect(screen.getByText("Print fair")).toBeTruthy();
  expect(screen.getByText("Nova")).toBeTruthy();
  expect(screen.getByText("Finish for ana@example.com")).toBeTruthy();
  expect(screen.getByText("removed.doc deleted")).toBeTruthy();
  expect(screen.getByText("old.txt renamed")).toBeTruthy();
  expect(container.querySelector("time")?.dateTime).toBe("2026-12-01T09:18:00.000Z");
  const current = screen.getByRole("button", { name: /flyer\.pdf saved.*Open current file/ });
  expect(container.querySelectorAll("button.cv-change")).toHaveLength(1);
  fireEvent.click(current);
  expect(open).toHaveBeenCalledWith({ kind: "file", path: source });
  fireEvent.click(screen.getByText("Load older"));
  await screen.findByText("earlier.md saved");
  expect(screen.queryByText(/Library/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "What’s included?" }));
  expect(screen.getByText(/Library/)).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Canvas changes" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to changes" }));
  expect(screen.getByText("Layout saved")).toBeTruthy();
  expect(screen.getByText("Link visitor")).toBeTruthy();
  expect(container.innerHTML).not.toMatch(
    /generated-|confidential|internal-key|offsite|canvas\.dohc|private\.txt|canvas-b537/,
  );
  expect(screen.queryByText("Load older")).toBeNull();
  expect(listHistory.mock.calls.map(([payload]) => payload)).toEqual([
    { workspaceId: "workspace", pathPrefix: folder, limit: 50 },
    { workspaceId: "workspace", pathPrefix: folder, limit: 50, cursor },
  ]);
});

it("retracts older results on a policy refusal and distinguishes retry, settling and empty history", async () => {
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)], { nextCursor: timelineCursor() }))
    .mockResolvedValueOnce({
      status: "policy-unreadable",
      unreadable: [".dohc"],
      policyErrors: ["internal-key"],
    })
    .mockRejectedValueOnce(new Error("internal-key"))
    .mockResolvedValueOnce({ status: "updating" })
    .mockResolvedValueOnce(timelinePage([]));
  const { container } = setup();
  fireEvent.click(await screen.findByText("Load older"));
  await screen.findByText(/access rules/);
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText(/Couldn’t load/);
  expect(container.innerHTML).not.toContain("internal-key");
  expect(screen.queryByText("No saved changes yet.")).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText("No saved changes yet.");
  expect(listHistory.mock.lastCall?.[0].cursor).toBeUndefined();
});

it("drops a late page when switching canvases in the same workspace", async () => {
  const old = deferred<ListHistoryResult>();
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)], { nextCursor: timelineCursor() }))
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(timelinePage([file("canvas-two/new.md")]));
  const { switchCanvas } = setup();
  fireEvent.click(await screen.findByText("Load older"));
  switchCanvas();
  await screen.findByText("new.md saved");
  await act(async () => old.resolve(timelinePage([file(folder + "/stale.md")])));
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
  expect(screen.queryByText(/stale\.md/)).toBeNull();
  expect(screen.getByText("new.md saved")).toBeTruthy();
});

it("drops the newest page's rows when a broad change's read fails", async () => {
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)]))
    .mockRejectedValueOnce(new Error("internal-key"));
  setup();
  await screen.findByText("flyer.pdf saved");
  vi.useFakeTimers();
  await activity({ workspaceId: "workspace" });
  await settle();
  expect(screen.getByText(/Couldn’t load/)).toBeTruthy();
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
});

it("asks privately about visible changes only and stops a pending request on a canvas switch", async () => {
  const answer = deferred<{ answer: string }>();
  listHistory.mockResolvedValue(
    timelinePage([
      file(source, { id: "first" }),
      file(folder + "/private.txt", { id: "private", protected: true }),
      file(folder + "/removed.doc", { id: "second", operation: "delete" }),
    ]),
  );
  preparePrivateAsk.mockResolvedValue({
    revision: "observed",
    canEdit: false,
    evidence: "Mia saved flyer.pdf",
    agents: [{ id: "nova", name: "Nova" }],
  });
  askPrivately.mockReturnValue(answer.promise);
  stopPrivateAsk.mockResolvedValue(undefined);
  const { switchCanvas } = setup();
  await screen.findByText("flyer.pdf saved");
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  const input = await screen.findByRole("textbox", { name: "Question" });
  const target = {
    workspaceId: "workspace",
    canvasFolder: folder,
    origin: { kind: "history", momentIds: ["first", "second"] },
  };
  expect(preparePrivateAsk).toHaveBeenCalledWith(target);
  expect(askPrivately).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "What changed?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  expect(askPrivately).toHaveBeenCalledWith({
    ...target,
    agentId: "nova",
    question: "What changed?",
    allowEdits: false,
    revision: "observed",
    requestId: expect.any(String),
  });
  switchCanvas();
  expect(stopPrivateAsk).toHaveBeenCalledWith({
    workspaceId: "workspace",
    requestId: askPrivately.mock.calls[0]![0].requestId,
  });
  await act(async () => answer.resolve({ answer: "Old canvas answer" }));
  expect(screen.queryByText("Old canvas answer")).toBeNull();
});

it("keeps the question editable on a refused send and never displays a stopped answer", async () => {
  listHistory.mockResolvedValue(timelinePage([file(source)]));
  const reply = deferred<{ answer: string }>();
  const stopping = deferred<void>();
  const agents = [
    { id: "disabled", name: "Local", reason: "Choose another agent." },
    { id: "nova", name: "Nova" },
  ];
  preparePrivateAsk
    .mockResolvedValueOnce({
      draftKey: "flyer",
      revision: "old",
      evidence: "First version",
      canEdit: true,
      agents,
    })
    .mockResolvedValueOnce({
      draftKey: "flyer",
      revision: "new",
      evidence: "Current version",
      preview: "flyer.pdf saved",
      canEdit: true,
      agents,
    });
  askPrivately.mockRejectedValueOnce(new Error("Changed")).mockReturnValueOnce(reply.promise);
  stopPrivateAsk.mockReturnValueOnce(stopping.promise);
  setup();
  fireEvent.click(await screen.findByRole("button", { name: "Ask my agent about flyer.pdf" }));
  const field = await screen.findByRole("textbox", { name: "Question" });
  fireEvent.change(field, { target: { value: "What's the deadline?" } });
  const picker = screen.getByRole("combobox", { name: "Your agent" });
  fireEvent.change(picker, { target: { value: "disabled" } });
  expect(screen.getByText("Choose another agent.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Ask Local" }).disabled).toBe(true);
  fireEvent.change(picker, { target: { value: "nova" } });
  const allow = () => screen.getByRole<HTMLInputElement>("checkbox", { name: /Allow edits/ });
  expect(allow().checked).toBe(false);
  fireEvent.click(allow());
  fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  fireEvent.click(await screen.findByText("Refresh context"));
  await screen.findByText("Current version");
  expect(screen.getByDisplayValue("What's the deadline?")).toBeTruthy();
  expect(askPrivately).toHaveBeenCalledTimes(1);
  expect(askPrivately.mock.calls[0]![0].allowEdits).toBe(true);
  expect(allow().checked).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  expect(askPrivately.mock.calls[1]![0]).toMatchObject({ revision: "new", allowEdits: false });
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await act(async () => reply.resolve({ answer: "Late answer" }));
  await act(async () => stopping.resolve());
  expect(screen.queryByText("Late answer")).toBeNull();
  expect(screen.getByDisplayValue("What's the deadline?")).toBeTruthy();
});

it("restores an unsent question only for the same selection and closes a private answer on account change", async () => {
  listHistory.mockResolvedValue(timelinePage([file(source), file(folder + "/Order.md")]));
  preparePrivateAsk.mockImplementation(async ({ origin }) => ({
    preview: "Saved",
    evidence: "> Saved",
    canEdit: true,
    draftKey: origin.momentIds.join(","),
    revision: origin.momentIds.join(","),
    agents: [{ id: "nova", name: "Nova" }],
  }));
  askPrivately.mockResolvedValue({ answer: "Private order details" });
  setup();
  const open = async (name: string) => {
    fireEvent.click(await screen.findByRole("button", { name: "Ask my agent about " + name }));
    return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question" });
  };
  const close = () =>
    fireEvent.click(screen.getByRole("button", { name: "Close private question" }));
  fireEvent.change(await open("flyer.pdf"), { target: { value: "Anything missing?" } });
  fireEvent.click(screen.getByRole("checkbox"));
  close();
  expect((await open("Order.md")).value).toBe("");
  close();
  expect((await open("flyer.pdf")).value).toBe("Anything missing?");
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  await screen.findByText("Private order details");
  act(() => listeners.session.forEach((listener) => listener()));
  expect(screen.queryByText("Private order details")).toBeNull();
  expect((await open("flyer.pdf")).value).toBe("");
  expect(localStorage.length).toBe(0);
});

it("keeps an unsent question across context refresh and clears it for every revision after send", async () => {
  listHistory.mockResolvedValue(timelinePage([file(source)]));
  let revision = "before";
  let draftKey = "alice";
  preparePrivateAsk.mockImplementation(async () => ({
    preview: revision,
    evidence: "> Saved",
    canEdit: true,
    revision,
    draftKey,
    agents: [{ id: "nova", name: "Nova" }],
  }));
  askPrivately.mockRejectedValueOnce(new Error("Changed")).mockResolvedValue({ answer: "Done" });
  setup();
  const open = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Ask my agent about flyer.pdf" }));
    return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question" });
  };
  const close = () =>
    fireEvent.click(screen.getByRole("button", { name: "Close private question" }));
  const send = () => fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  fireEvent.change(await open(), { target: { value: "Check stock" } });
  revision = "with Stock";
  send();
  fireEvent.click(await screen.findByText("Refresh context"));
  await screen.findByText(revision);
  close();
  draftKey = "bob";
  expect((await open()).value).toBe("");
  close();
  draftKey = "alice";
  const question = await open();
  expect.soft(question.value).toBe("Check stock");
  fireEvent.change(question, { target: { value: "Check the stock" } });
  send();
  await screen.findByText("Done");
  close();
  revision = "before";
  expect((await open()).value).toBe("");
});

it("keeps a move from outside visible and asks only about the other changes", async () => {
  listHistory.mockResolvedValue(
    timelinePage([
      file(source, { id: "safe" }),
      file(folder + "/Plan.md", { id: "moved", operation: "rename", fromOutsideFolder: true }),
    ]),
  );
  preparePrivateAsk.mockResolvedValue({
    draftKey: "me",
    preview: "Saved",
    revision: "now",
    canEdit: false,
    evidence: "> Saved",
    agents: [{ id: "nova", name: "Nova" }],
  });
  setup();
  await screen.findByText("Plan.md renamed");
  expect.soft(screen.queryByRole("button", { name: "Ask my agent about Plan.md" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  await screen.findByRole("textbox", { name: "Question" });
  expect(preparePrivateAsk).toHaveBeenCalledWith(
    expect.objectContaining({
      origin: { kind: "history", momentIds: ["safe"] },
    }),
  );
});

it("opens an owner's list separately from file changes and retracts it on a policy failure", async () => {
  listHistory.mockResolvedValueOnce(timelinePage([])).mockResolvedValueOnce({
    status: "policy-unreadable",
    unreadable: [".dohc"],
    policyErrors: ["internal-key"],
  });
  const open = vi.fn();
  const { container } = setup([{ id: "internal-id", name: "Orders · Stock", open }]);
  fireEvent.click(
    await screen.findByRole("button", { name: /Orders · Stock.*All changes to this list/i }),
  );
  expect(open).toHaveBeenCalledOnce();
  expect(container.innerHTML).not.toContain("internal-id");
  fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
  await screen.findByText(/access rules/);
  expect(screen.queryByText("Orders · Stock")).toBeNull();
});

it("keeps a verified list in place through saves and waits for a successful retry after failure", async () => {
  const saving = deferred<ListHistoryResult>();
  const retry = deferred<ListHistoryResult>();
  listHistory
    .mockResolvedValueOnce(timelinePage([]))
    .mockReturnValueOnce(saving.promise)
    .mockReturnValueOnce(retry.promise);
  const stock = { id: "stock", name: "Stock", open: vi.fn() };
  const { sources } = setup([stock]);
  const button = await screen.findByRole("button", { name: /Stock/ });
  vi.useFakeTimers();
  activity({ workspaceId: "workspace", paths: [source] });
  await settle();
  sources(true, [stock, { id: "other", name: "Other", open: vi.fn() }]);
  expect(screen.queryByRole("button", { name: /Stock/ })).toBe(button);
  expect(screen.queryByText("Other")).toBeNull();
  sources(false);
  await act(async () => saving.reject(new Error("read failed")));
  expect(screen.queryByText("Stock")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.queryByText("Stock")).toBeNull();
  await act(async () => retry.resolve(timelinePage([])));
  expect(screen.getByText("Stock")).toBeTruthy();
});

it("drops withdrawn list actions during listing refresh and does not revive them on retry", async () => {
  listHistory.mockResolvedValue(timelinePage([]));
  const { sources } = setup([{ id: "stock", name: "Stock", open: vi.fn() }]);
  const button = await screen.findByRole("button", { name: /Stock/ });
  sources(true);
  expect(screen.queryByRole("button", { name: /Stock/ })).toBe(button);
  sources(true, []);
  expect(screen.queryByText("Stock")).toBeNull();
  sources(true);
  expect(screen.queryByText("Stock")).toBeNull();
  sources(false);
  expect(screen.getByText("Stock")).toBeTruthy();
});
