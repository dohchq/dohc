import { afterEach, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../testing/deferred";
import {
  createMoveAcceptedEditsGuard,
  MOVE_ACCEPTED_EDITS_WAIT_MS,
  type LiveDocumentPath,
} from "./moveAcceptedEditsGuard";

afterEach(() => vi.useRealTimers());

const pages: LiveDocumentPath[] = [
  { path: "Notes/Page.md", objectId: "page" },
  { path: "Notes/Other.md", objectId: "other" },
  { path: "Plans/Trip.md", objectId: "trip" },
];

function harness() {
  vi.useFakeTimers();
  const owner: Array<{
    workspaceId: string;
    objectIds: readonly string[];
    signal: AbortSignal;
    reply: Deferred<boolean>;
  }> = [];
  const relay: Array<{ workspaceId: string; signal: AbortSignal; reply: Deferred<void> }> = [];
  const guard = createMoveAcceptedEditsGuard({
    now: () => Date.now(),
    liveDocuments: (id) => (id === "workspace" ? pages : undefined),
    offline: () => false,
    ownerCatchUp(workspaceId, objectIds, signal) {
      const reply = deferred<boolean>();
      owner.push({ workspaceId, objectIds, signal, reply });
      return reply.promise;
    },
    relayCatchUp(workspaceId, signal) {
      const reply = deferred();
      relay.push({ workspaceId, signal, reply });
      return reply.promise;
    },
  });
  const move = (path: string, workspaceId = "workspace") => {
    const state = { done: false };
    const wait = guard
      .beforeMove(workspaceId, async () => path)
      .then(() => {
        state.done = true;
      });
    return Object.assign(state, { wait });
  };
  return {
    owner,
    relay,
    move,
    settle: () => vi.advanceTimersByTimeAsync(0),
    at: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

it("matches the stored spelling at or under the path, never a partial name or another spelling", async () => {
  const h = harness();
  for (const path of ["Notes/Pa", "notes/page.md", "notes", "Note"]) {
    const other = h.move(path);
    await h.settle();
    expect(other.done, path).toBe(true);
  }
  expect(h.owner).toEqual([]);
  const file = h.move("Notes/Page.md");
  await h.settle();
  expect(h.owner.map((call) => call.objectIds)).toEqual([["page"]]);
  h.owner[0]!.reply.resolve(true);
  await h.settle();
  h.relay[0]!.reply.resolve();
  await file.wait;
  const folder = h.move("Notes");
  await h.settle();
  expect(h.owner[1]!.objectIds).toEqual(["page", "other"]);
  h.owner[1]!.reply.resolve(true);
  await h.settle();
  h.relay[1]!.reply.resolve();
  await folder.wait;
});

it("goes ahead at the deadline, aborts the attempt, and starts no pull for a late answer", async () => {
  const h = harness();
  const moved = h.move("Notes/Page.md");
  await h.at(MOVE_ACCEPTED_EDITS_WAIT_MS - 1);
  expect(moved.done).toBe(false);
  expect(h.owner[0]!.signal.aborted).toBe(false);
  await h.at(1);
  expect(moved.done).toBe(true);
  expect(h.owner[0]!.signal.aborted).toBe(true);
  h.owner[0]!.reply.resolve(true);
  await h.settle();
  expect(h.relay).toEqual([]);
});

it("keeps a shared sync alive for the later move after the first deadline", async () => {
  const h = harness();
  const folder = h.move("Notes");
  await h.at(1_000);
  const page = h.move("Notes/Page.md");
  await h.at(MOVE_ACCEPTED_EDITS_WAIT_MS - 1_000);
  expect(folder.done).toBe(true);
  expect(page.done).toBe(false);
  expect(h.owner).toHaveLength(1);
  expect(h.owner[0]!.signal.aborted).toBe(false);

  h.owner[0]!.reply.reject(new Error("owner sync failed"));
  await h.settle();
  expect(h.relay).toHaveLength(1);
  expect(page.done).toBe(false);
  h.relay[0]!.reply.resolve();
  await page.wait;
  expect(h.owner).toHaveLength(1);
});

it("a move for another page that arrives during owner sync gets its own owner sync and pull", async () => {
  const h = harness();
  const first = h.move("Notes/Page.md");
  await h.settle();
  const second = h.move("Plans/Trip.md");
  await h.settle();
  expect(h.owner).toHaveLength(1);
  h.owner[0]!.reply.resolve(true);
  await h.settle();
  h.relay[0]!.reply.resolve();
  await h.settle();
  expect(first.done).toBe(true);
  expect(second.done).toBe(false);
  expect(h.owner).toHaveLength(2);
  expect(h.owner[1]!.objectIds).toEqual(["trip"]);
  h.owner[1]!.reply.resolve(true);
  await h.settle();
  expect(second.done).toBe(false);
  h.relay[1]!.reply.resolve();
  await h.settle();
  expect(second.done).toBe(true);
  expect(h.owner).toHaveLength(2);
});
