import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartAfterFailedWrite } from "./restartAfterFailedWrite";
import { SecondCopyTakenError } from "./secondCopyLog";
import { SecondCopyProblem } from "./secondCopyStart";
import { RelayHistoryChangedError } from "./storage/writeOwner";

const sqlite = (errcode: number) =>
  Object.assign(new Error("private words"), { code: "ERR_SQLITE_ERROR", errcode });

function relay() {
  const storage = new AbortController();
  const state: { failure: unknown; free: number } = { failure: undefined, free: 50e9 };
  const exit = vi.fn();
  const start = () =>
    restartAfterFailedWrite({
      storage: {
        unavailable: storage.signal,
        get failure() {
          return state.failure;
        },
      },
      folders: ["/data", "/continuity"],
      shuttingDown: () => false,
      exit,
      space: async (folder) => ({
        free: folder === "/continuity" ? state.free : 50e9,
        total: 100e9,
      }),
    });
  const fail = (error?: unknown) => {
    state.failure = error;
    storage.abort();
  };
  return { state, exit, start, fail };
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const logged = () => log.mock.calls.join("\n");

describe("restarting after a failed write", () => {
  it("stays stopped while any disk is full, says so once, and exits when there is room", async () => {
    const f = relay();
    f.state.free = 99e6;
    f.start();
    f.fail(sqlite(13));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.exit).not.toHaveBeenCalled();
    expect(logged().match(/\/continuity has 99 MB free and needs 100 MB/g)).toHaveLength(1);
    f.state.free = 100e6;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.exit).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "another server took the second copy",
      new SecondCopyTakenError("Another server has taken over."),
      /Another server has taken over\. Syncing stays stopped\. Find out which server/,
    ],
    [
      "too many changes by another program",
      new SecondCopyProblem("The limit is 10."),
      /The limit is 10\. Syncing stays stopped\.$/,
    ],
    ["another writer", new RelayHistoryChangedError("changed"), /Find and stop any other relay/],
    ["a damaged database", sqlite(11), /self-host-recovery/],
  ])("stays stopped after %s", async (_name, error, words) => {
    const f = relay();
    f.start();
    f.fail(error);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.exit).not.toHaveBeenCalled();
    expect(logged()).toMatch(words);
  });
});
