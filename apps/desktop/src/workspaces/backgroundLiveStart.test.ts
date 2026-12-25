import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundLiveStart, type BackgroundLiveStartOptions } from "./backgroundLiveStart";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

const QUIET = 5_000;
const GAP = 1_000;

function setup(overrides: Partial<BackgroundLiveStartOptions> = {}) {
  const started: string[] = [];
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
    onError: () => {},
    quietMs: QUIET,
    gapMs: GAP,
    maxWaitMs: 60_000,
    ...overrides,
  };
  return { queue: createBackgroundLiveStart(options), started };
}

describe("background live start", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
  });
});
