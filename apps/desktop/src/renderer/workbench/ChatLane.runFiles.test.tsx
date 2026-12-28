// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatChannelRecord } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { bridgeMock, channel, message, thread } from "./chatBridgeMock.testHarness";
import { RoomLane } from "./ChatLane.testHarness";
import { PendingSendsProvider } from "./pendingSends";
import { ReactionStoreProvider } from "./reactionStore";

const listEngineMoments = vi.fn();
const open = vi.fn();
const run = {
  runId: "first",
  threadId: "thread-1",
  triggerMessageId: "ask",
  command: "agent",
  startedAtMs: 1,
  endedAtMs: 2,
};
const agent = { kind: "agent", agentId: "nova", agentRunId: run.runId };
const saved = {
  objectId: "plan",
  path: "Trip/Plan.md",
  operation: "write",
  origin: "api",
  authors: [agent],
};
const files = ["Trip/Plan.md", "Map.md", "Claim.md", "Day.md", "Night.md"].map((path) => ({
  path,
  label: path,
}));

function lane(scope: Partial<ChatChannelRecord> = {}, workspaceId = "home") {
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <RoomLane
            workspaceId={workspaceId}
            channel={channel({ type: "chat", fileLinks: { kind: "any" }, ...scope })}
            mentionCandidates={[]}
            onError={vi.fn()}
            revision={0}
            onOpenPath={open}
            fileCandidates={files}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

beforeEach(() => {
  open.mockReset();
  listEngineMoments.mockReset();
  Object.assign(window.dohcDesktop!, { listEngineMoments });
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
  bridgeMock.listChatMessages.mockResolvedValue({
    messages: [
      message({ id: "a", body: "Working", authorKind: "agent", createdAtMs: 1 }),
      message({ id: "b", body: "I saved Claim.md", authorKind: "agent", createdAtMs: 2 }),
      message({ id: "c", body: "Done", authorKind: "agent", createdAtMs: 3 }),
    ],
  });
  bridgeMock.chatRunRecordsForThread.mockResolvedValue({
    runs: { a: run, b: run, c: { ...run, runId: "second" } },
  });
});

it("links only files History attributes to each ended run, once under its last reply", async () => {
  const user = userEvent.setup();
  const claim = { ...saved, objectId: "claim", path: "Claim.md" };
  listEngineMoments.mockResolvedValue({
    moments: [
      saved,
      saved,
      { ...saved, objectId: "map", path: "Map.md", authors: [{ ...agent, agentRunId: "second" }] },
      { ...claim, authors: [{ ...agent, agentRunId: "unrelated" }] },
      { ...claim, authors: [{ kind: "agent", agentId: "nova" }] },
      { ...claim, authors: [agent, { kind: "human" }] },
      { ...claim, origin: "restore" },
      { ...claim, origin: "capture-recovery" },
      { ...claim, protected: true },
      { ...claim, operation: "delete" },
      { ...saved, objectId: "gone", path: "Gone.md" },
    ],
  });
  render(lane());
  const link = await screen.findByRole("button", { name: "Open Trip/Plan.md" });
  expect(screen.getByText("I saved Claim.md").closest("li")!.contains(link)).toBe(true);
  expect(
    within(screen.getByText("Done").closest("li")!).getByRole("button", { name: "Open Map.md" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open Claim.md" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Open Gone.md" })).toBeNull();
  link.focus();
  await user.keyboard("{Enter}");
  expect(open).toHaveBeenCalledWith("Trip/Plan.md", undefined, "plan");
  expect(listEngineMoments.mock.calls).toEqual([
    [{ workspaceId: "home", limit: 50 }],
    [{ workspaceId: "home", objectId: "plan", limit: 1 }],
  ]);
});

it("reads when a run ends and expands the links without another read", async () => {
  let refresh: () => void;
  bridgeMock.onWorkspaceActivity.mockImplementation((callback) => {
    refresh = () => callback({ workspaceId: "home", chatChanged: true });
    return vi.fn();
  });
  bridgeMock.chatRunRecordsForThread.mockResolvedValueOnce({
    runs: { a: { ...run, endedAtMs: undefined } },
  });
  listEngineMoments.mockResolvedValue({
    moments: files.map(({ path }) => ({ ...saved, objectId: path, path })),
  });
  render(lane());
  await screen.findByText("Done");
  expect(listEngineMoments).not.toHaveBeenCalled();
  await act(async () => refresh());
  const more = await screen.findByRole("button", { name: "+2 more" });
  expect(screen.queryByRole("button", { name: "Open Night.md" })).toBeNull();
  await userEvent.click(more);
  expect(screen.getByRole("button", { name: "Open Night.md" })).toBeTruthy();
  bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
  await act(async () => refresh());
  expect(listEngineMoments).toHaveBeenCalledOnce();
});

it.each([
  { roomShared: true },
  { fileLinks: undefined },
  { fileLinks: { kind: "shared", shares: [["Trip"]] } },
] satisfies Partial<ChatChannelRecord>[])(
  "does not read private History for a shared Room %j",
  async (scope) => {
    render(lane(scope));
    await screen.findByText("Done");
    expect(listEngineMoments).not.toHaveBeenCalled();
  },
);

it.each(["share", "switch"])("ignores a late History read after a Room %s", async (action) => {
  const pending = deferred<{ moments: (typeof saved)[] }>();
  listEngineMoments.mockReturnValueOnce(pending.promise).mockResolvedValue({ moments: [] });
  const view = render(lane());
  await waitFor(() => expect(listEngineMoments).toHaveBeenCalledOnce());
  view.rerender(action === "share" ? lane({ roomShared: true }) : lane({}, "other"));
  await screen.findByText("Done");
  await act(async () => pending.resolve({ moments: [saved] }));
  expect(screen.queryByRole("button", { name: "Open Trip/Plan.md" })).toBeNull();
});

it("keeps a reply visible without claiming what changed while History is updating", async () => {
  listEngineMoments.mockResolvedValue({ status: "updating" });
  render(lane());
  await waitFor(() => expect(listEngineMoments).toHaveBeenCalledOnce());
  expect(screen.getByText("I saved Claim.md")).toBeTruthy();
  expect(screen.queryByText(/^(Saved changes|No changes)/u)).toBeNull();
});

it("keeps the link on the saved file when another file takes its name", async () => {
  listEngineMoments.mockResolvedValue({
    moments: [
      { ...saved, objectId: "replacement", authors: [] },
      { ...saved, path: "Map.md", operation: "rename", authors: [] },
      saved,
    ],
  });
  render(lane());
  await screen.findByText("Saved changes");
  expect(screen.queryByRole("button", { name: "Open Trip/Plan.md" })).toBeNull();
  expect(screen.getByRole("button", { name: "Open Map.md" })).toBeTruthy();
});

it("finds a save when History finishes updating", async () => {
  listEngineMoments
    .mockResolvedValueOnce({ status: "updating" })
    .mockResolvedValue({ moments: [saved] });
  render(lane());
  await screen.findByRole("button", { name: "Open Trip/Plan.md" });
});

it("checks for a rename between displaying and following a saved link", async () => {
  listEngineMoments
    .mockResolvedValueOnce({ moments: [saved] })
    .mockResolvedValue({ moments: [{ ...saved, operation: "rename", path: "Moved.md" }] });
  render(lane());
  await userEvent.click(await screen.findByRole("button", { name: "Open Trip/Plan.md" }));
  await screen.findByText(/Couldn’t confirm this file/);
  expect(open).not.toHaveBeenCalled();
});
