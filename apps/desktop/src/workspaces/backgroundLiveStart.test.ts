import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundLiveStart, type BackgroundLiveStartOptions } from "./backgroundLiveStart";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

const QUIET = 5_000;
const GAP = 1_000;

function setup(overrides: Partial<BackgroundLiveStartOptions> = {}) {
  const started: string[] = [];
  const errors: unknown[] = [];
  const options: BackgroundLiveStartOptions = {
    eligible: () => true,
    noteIdentity: async (_workspaceId, path) => ({ versionId: "main", objectId: `object:${path}` }),
    showsOnPhone: async () => true,
    catchUp: async () => true,
    relayLiveNotes: async () => new Set(),
    noteBytes: async () => 10,
    isLossyNote: async () => false,
    writtenOnlyByThisAccount: async () => false,
    start: async (workspaceId, path) => {
      started.push(`${workspaceId}:${path}`);
    },
    onError: (_message, error) => errors.push(error),
    quietMs: QUIET,
    gapMs: GAP,
    maxWaitMs: 60_000,
    ...overrides,
  };
  return { queue: createBackgroundLiveStart(options), started, errors };
}

describe("background live start", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts a written Markdown note once capture has been quiet", async () => {
    const { queue, started } = setup();
    queue.note("w", ["notes/agent.md"]);
    await vi.advanceTimersByTimeAsync(QUIET - 1);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toEqual(["w:notes/agent.md"]);
  });

  it("starts one note at a time, a gap apart", async () => {
    let release!: () => void;
    let inFlight = 0;
    let most = 0;
    const order: string[] = [];
    const { queue } = setup({
      start: async (_workspaceId, path) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        order.push(path);
        await new Promise<void>((resolve) => (release = resolve));
        inFlight -= 1;
      },
    });
    queue.note("w", ["a.md", "b.md", "c.md"]);
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(order).toEqual(["a.md"]);
    // A note captured while one starts waits for it.
    queue.note("w", ["d.md"]);
    await vi.advanceTimersByTimeAsync(10 * GAP);
    expect(order).toEqual(["a.md"]);
    release();
    await vi.advanceTimersByTimeAsync(GAP - 1);
    expect(order).toEqual(["a.md"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["a.md", "b.md"]);
    release();
    await vi.advanceTimersByTimeAsync(GAP);
    release();
    await vi.advanceTimersByTimeAsync(GAP);
    release();
    await vi.advanceTimersByTimeAsync(GAP);
    expect(order).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(most).toBe(1);
  });

  it("skips a note past the live size cap, and starts one at the cap", async () => {
    const sizes: Record<string, number> = {
      "big.md": WYSIWYG_MARKDOWN_THRESHOLD_BYTES + 1,
      "edge.md": WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
    };
    const lossyChecks: string[] = [];
    const { queue, started } = setup({
      noteBytes: async (_workspaceId, path) => sizes[path] ?? null,
      isLossyNote: async (_workspaceId, path) => {
        lossyChecks.push(path);
        return false;
      },
    });
    queue.note("w", ["big.md", "edge.md", "gone.md"]);
    await vi.advanceTimersByTimeAsync(QUIET + 10 * GAP);
    expect(started).toEqual(["w:edge.md"]);
    // A big or missing note is never read whole.
    expect(lossyChecks).toEqual(["edge.md"]);
  });

  it("fails closed on transient live-notes failure and retries after the next pull", async () => {
    let available = false;
    const { queue, started } = setup({
      relayLiveNotes: async () => (available ? new Set() : null),
    });
    queue.note("w", ["a.md"]);
    await vi.advanceTimersByTimeAsync(QUIET + GAP);
    expect(started).toEqual([]);

    available = true;
    queue.retry("w");
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(started).toEqual(["w:a.md"]);
  });

  it("leaves a pulled note this account wrote to the device that wrote it", async () => {
    const asked: string[] = [];
    const { queue, started } = setup({
      writtenOnlyByThisAccount: async (_workspaceId, objectId) => {
        asked.push(objectId);
        return objectId === "object:mine.md";
      },
    });
    queue.pulled("w", ["mine.md", "teammate.md"]);
    await vi.advanceTimersByTimeAsync(QUIET + 10 * GAP);
    expect(started).toEqual(["w:teammate.md"]);
    expect(asked).toEqual(["object:mine.md", "object:teammate.md"]);
  });

  it("starts nothing in a workspace its server doesn't confirm shows on the phone", async () => {
    const asked: string[] = [];
    const { queue, started } = setup({
      showsOnPhone: async (workspaceId) => {
        asked.push(workspaceId);
        return workspaceId === "shown";
      },
    });
    queue.note("hidden", ["a.md"]);
    queue.note("shown", ["b.md"]);
    // The server is asked when the note's turn comes, not when capture records it.
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(QUIET + 10 * GAP);
    expect(asked).toEqual(["hidden", "shown"]);
    expect(started).toEqual(["shown:b.md"]);
  });

  describe("stopping", () => {
    // A start that holds its note open until released.
    function heldOpen() {
      const releases: Array<() => void> = [];
      const started: string[] = [];
      const ended: string[] = [];
      const start = async (workspaceId: string, path: string) => {
        started.push(`${workspaceId}:${path}`);
        await new Promise<void>((resolve) => releases.push(resolve));
        ended.push(`${workspaceId}:${path}`);
      };
      return { start, started, ended, release: () => releases.shift()!() };
    }

    function settledFlag(promise: Promise<void>) {
      const state = { settled: false };
      void promise.then(() => (state.settled = true));
      return state;
    }

    it("on quit, takes no more notes and waits for the start in flight to close", async () => {
      const held = heldOpen();
      const { queue } = setup({ start: held.start });
      queue.note("w", ["a.md", "b.md"]);
      await vi.advanceTimersByTimeAsync(QUIET);
      expect(held.started).toEqual(["w:a.md"]);

      const stopping = settledFlag(queue.stop());
      queue.note("w", ["c.md"]);
      await vi.advanceTimersByTimeAsync(10 * GAP);
      expect(stopping.settled).toBe(false);
      held.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopping.settled).toBe(true);
      expect(held.ended).toEqual(["w:a.md"]);
      await vi.advanceTimersByTimeAsync(QUIET + 10 * GAP);
      expect(held.started).toEqual(["w:a.md"]);
    });

    it("on workspace close, forgets only that workspace's notes and waits only for its start", async () => {
      const held = heldOpen();
      const { queue } = setup({ start: held.start });
      queue.note("closing", ["a.md", "b.md"]);
      queue.note("open", ["c.md"]);
      await vi.advanceTimersByTimeAsync(QUIET);
      expect(held.started).toEqual(["closing:a.md"]);

      // Another workspace's close doesn't wait for this start.
      const other = settledFlag(queue.drop("elsewhere"));
      await vi.advanceTimersByTimeAsync(0);
      expect(other.settled).toBe(true);

      const closing = settledFlag(queue.drop("closing"));
      await vi.advanceTimersByTimeAsync(0);
      expect(closing.settled).toBe(false);
      held.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(closing.settled).toBe(true);
      await vi.advanceTimersByTimeAsync(GAP);
      expect(held.started).toEqual(["closing:a.md", "open:c.md"]);
      held.release();
    });
  });
});
