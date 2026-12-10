// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { DATASET_OWNER_ONLY, ipcWireError } from "../../ipc/errorWords";
import type { CollectionChangeRow } from "../../workspaces/collectionChange";
import { loadCollectionChange, undoCollectionChange } from "../collections/collectionChangeFlow";
import {
  ask,
  proposalPath,
  world,
  type World,
} from "../collections/collectionChangeFlow.testHarness";
import { CollectionChangeCard } from "./CollectionChangeCard";

// The flow as it is, with Load and Undo replaceable for a test that needs an undoable change.
vi.mock("../collections/collectionChangeFlow", async (importOriginal) => {
  const flow = await importOriginal<typeof import("../collections/collectionChangeFlow")>();
  return {
    ...flow,
    loadCollectionChange: vi.fn(flow.loadCollectionChange),
    undoCollectionChange: vi.fn(flow.undoCollectionChange),
  };
});

const posted: ChatMessageRecord = {
  id: "message-1",
  threadId: "thread-1",
  presentation: { group: "agent", hue: null, self: false },
  authorKind: "agent",
  authorDisplayName: "Claude Code",
  body: "Here's the due date you asked for.",
  createdAtMs: 3_000,
};
const onReply = vi.fn(
  async (_input: { body: string; resolves: boolean; attach?: string }) => undefined,
);
const onError = vi.fn();
const onNotice = vi.fn();
let place: World;
// Cards remember what they showed for the session, so each test posts its own message.
let message = posted,
  posts = 0;

beforeEach(() => {
  place = world();
  message = { ...posted, id: `message-${++posts}` };
  vi.stubGlobal("dohcDesktop", place.api);
  localStorage.clear();
  onReply.mockClear();
  onError.mockClear();
  onNotice.mockClear();
  vi.mocked(undoCollectionChange).mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const card = () =>
  render(
    <CollectionChangeCard
      workspaceId="w"
      message={message}
      path={proposalPath}
      locked={false}
      onReply={onReply}
      onError={onError}
      onNotice={onNotice}
      chatName="#Sign-ups"
      testIdPrefix="lane"
    />,
  );

it("keeps its frame when the Collection can't be read, and offers Try again there", async () => {
  ask(place);
  vi.mocked(place.api.dataset).mockRejectedValueOnce(new Error("dohc couldn't open Volunteers."));
  card();
  const failed = await screen.findByTestId("lane-change-load-failed");
  expect(screen.getByTestId("lane-change-loading").textContent).toContain("Change to Volunteers");
  expect(failed.textContent).toContain("dohc couldn't open Volunteers.");
  expect(within(failed).queryByTestId("lane-change-owner-only")).toBeNull();
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  await screen.findByTestId("lane-change-card");
});

it("applies the rows it showed and answers the message as the person who clicked", async () => {
  const proposal = ask(place);
  card();
  const apply = await screen.findByTestId("lane-change-apply");
  expect(apply.textContent).toBe("Apply and delete 12 values");
  place.files[proposalPath] = JSON.stringify({
    ...proposal,
    rows: proposal.rows.filter((entry) => entry.kind !== "field-removed"),
  });
  fireEvent.click(apply);
  await waitFor(() =>
    expect(onReply).toHaveBeenCalledWith({
      body: "Applied the change to Volunteers.",
      resolves: true,
    }),
  );
  expect(place.head().revisionSha256).toBe(proposal.revisionSha256);
  expect(onError).not.toHaveBeenCalled();
  // The card shows it applied, so no notice says so.
  expect(onNotice).not.toHaveBeenCalled();
});

it("applies nothing when records changed so that the change deletes more, and points to the review", async () => {
  const proposal = ask(place);
  card();
  const apply = await screen.findByTestId("lane-change-apply");
  place.recount(13);
  fireEvent.click(apply);
  const failed = await screen.findByTestId("lane-change-failed");
  expect(failed.textContent).toBe(
    "Records changed after this was sent, and applying it would now delete 13 values, not 12. Review the source change to apply it.",
  );
  expect(screen.queryByTestId("lane-change-apply")).toBeNull();
  expect(screen.getByTestId("lane-change-review")).toBeTruthy();
  expect(place.head().revisionSha256).not.toBe(proposal.revisionSha256);
  expect(onReply).not.toHaveBeenCalled();
});

it("offers Try again for an Undo that fails after the chat closed, and says once it undid the change", async () => {
  const proposal = ask(place);
  const renamed: CollectionChangeRow = {
    kind: "collection-renamed",
    key: "collection:name",
    from: "Volunteers",
    to: "Helpers",
  };
  vi.mocked(loadCollectionChange).mockResolvedValueOnce({
    proposal,
    rows: [renamed],
    state: { kind: "applied", current: true },
  });
  vi.mocked(undoCollectionChange)
    .mockRejectedValueOnce(new Error("dohc could not prepare the undo."))
    .mockResolvedValueOnce(undefined);
  const view = card();
  fireEvent.click(await screen.findByTestId("lane-change-undo"));
  view.unmount();
  await waitFor(() =>
    expect(onError).toHaveBeenCalledWith(
      "dohc could not prepare the undo.",
      expect.any(Error),
      expect.any(Function),
    ),
  );
  (onError.mock.calls[0]![2] as () => void)();
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Undid the change to Volunteers"));
  expect(undoCollectionChange).toHaveBeenCalledTimes(2);
  expect(onReply).toHaveBeenCalledWith({
    body: "Undid the change to Volunteers.",
    resolves: false,
  });
  expect(onError).toHaveBeenCalledTimes(1);
});

it("tells a teammate in a shared view to ask the owner, with the lock and no Try again", async () => {
  ask(place);
  // A shared view refuses History, which the card reads first, as main does.
  const refused = Object.assign(
    new Error("Open the original workspace to manage this Collection."),
    { code: DATASET_OWNER_ONLY },
  );
  const dataset = vi.mocked(place.api.dataset).getMockImplementation()!;
  vi.mocked(place.api.dataset).mockImplementation(async (request) => {
    if (request.action === "historyRevision")
      throw new Error(
        `Error invoking remote method 'desktop:dataset': ${String(ipcWireError(refused))}`,
      );
    return dataset(request);
  });
  card();
  const failed = await screen.findByTestId("lane-change-load-failed");
  expect(screen.getByTestId("lane-change-loading").textContent).toContain("Change to Volunteers");
  expect(failed.textContent).toBe(
    "You cannot apply changes to Volunteers. Ask its owner to apply them.",
  );
  expect(within(failed).getByTestId("lane-change-owner-only")).toBeTruthy();
  expect(within(failed).getByRole("button", { name: "Copy" })).toBeTruthy();
  expect(within(failed).queryByRole("button", { name: "Try again" })).toBeNull();
  expect(onReply).not.toHaveBeenCalled();
});
