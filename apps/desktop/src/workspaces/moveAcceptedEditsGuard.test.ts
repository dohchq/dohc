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

function harness(options: { live?: readonly LiveDocumentPath[]; offline?: boolean } = {}) {
  vi.useFakeTimers();
  const owner: Array<{
    workspaceId: string;
    objectIds: readonly string[];
    signal: AbortSignal;
    reply: Deferred<boolean>;
  }> = [];
  const relay: Array<{ workspaceId: string; signal: AbortSignal; reply: Deferred<void> }> = [];
  const live = options.live === undefined ? pages : options.live;
  const offline = vi.fn(() => options.offline ?? false);
  let skew = 0;
  const guard = createMoveAcceptedEditsGuard({
    now: () => Date.now() + skew,
    liveDocuments: (id) => (id === "workspace" ? live : undefined),
    offline,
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
  const reads: string[] = [];
  const move = (path: string, workspaceId = "workspace") => {
    const state = { done: false };
    const wait = guard
      .beforeMove(workspaceId, async () => {
        reads.push(path);
        return path;
      })
      .then(() => {
        state.done = true;
      });
    return Object.assign(state, { wait });
  };
  return {
    owner,
    relay,
    offline,
    move,
    reads,
    settle: () => vi.advanceTimersByTimeAsync(0),
    at: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    jump: (ms: number) => {
      skew += ms;
    },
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

it("runs the owner sync, then the pull, before the move goes ahead", async () => {
  const h = harness();
  const moved = h.move("Notes/Page.md");
  await h.settle();
  expect(h.owner).toHaveLength(1);
  expect(h.relay).toEqual([]);
  h.owner[0]!.reply.resolve(true);
  await h.settle();
  expect(h.relay).toHaveLength(1);
  expect(h.relay[0]!.signal).toBe(h.owner[0]!.signal);
  expect(moved.done).toBe(false);
  h.relay[0]!.reply.resolve();
  await h.settle();
  expect(moved.done).toBe(true);
});

// Every way an owner sync can end: answered, not answered, or failed.
const answers = [
  { answer: "an answer", end: (reply: Deferred<boolean>) => reply.resolve(true) },
  { answer: "no answer", end: (reply: Deferred<boolean>) => reply.resolve(false) },
  {
    answer: "a failure",
    end: (reply: Deferred<boolean>) => reply.reject(new Error("transport closed")),
  },
];

it.each(answers)(
  "goes ahead at the deadline, aborts the attempt, and starts no pull for $answer that comes late",
  async ({ end }) => {
    const h = harness();
    const moved = h.move("Notes/Page.md");
    await h.at(MOVE_ACCEPTED_EDITS_WAIT_MS - 1);
    expect(moved.done).toBe(false);
    expect(h.owner[0]!.signal.aborted).toBe(false);
    await h.at(1);
    expect(moved.done).toBe(true);
    expect(h.owner[0]!.signal.aborted).toBe(true);
    end(h.owner[0]!.reply);
    await h.settle();
    expect(h.relay).toEqual([]);
  },
);

it.each([
  {
    phase: "owner sync",
    during: async (h: ReturnType<typeof harness>) => {
      await h.settle();
    },
  },
])(
  "a move for another page that arrives during the $phase gets its own owner sync and pull",
  async ({ during }) => {
    const h = harness();
    const first = h.move("Notes/Page.md");
    await h.settle();
    await during(h);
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
  },
);
