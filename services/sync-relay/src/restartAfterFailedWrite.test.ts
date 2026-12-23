import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartAfterFailedWrite } from "./restartAfterFailedWrite";
import { RelayHistoryChangedError } from "./storage/writeOwner";

const sqlite = (errcode: number) =>
  Object.assign(new Error("private words"), { code: "ERR_SQLITE_ERROR", errcode });

function relay() {
  const storage = new AbortController();
  const state: { failure: unknown; shuttingDown: boolean; free: number | string; data: number } = {
    failure: undefined,
    shuttingDown: false,
    free: 50e9,
    data: 50e9,
  };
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
      shuttingDown: () => state.shuttingDown,
      exit,
      space: async (folder) => {
        const free = folder === "/continuity" ? state.free : state.data;
        if (typeof free === "string")
          throw Object.assign(new Error("private words"), { code: free });
        return { free, total: 100e9 };
      },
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
  it("exits a minute after a failed write when there is room", async () => {
    const f = relay();
    f.start();
    f.fail(sqlite(10));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(f.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.exit).toHaveBeenCalledOnce();
    expect(logged()).toContain("A write failed (Error: ERR_SQLITE_ERROR (errcode 10))");
    expect(logged()).not.toContain("private words");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.exit).toHaveBeenCalledOnce();
  });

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

  it("waits while a disk cannot be read, and says so once", async () => {
    const f = relay();
    f.state.free = 0;
    f.start();
    f.fail(sqlite(13));
    await vi.advanceTimersByTimeAsync(60_000);
    f.state.free = "EIO";
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.exit).not.toHaveBeenCalled();
    expect(logged().match(/The free space of \/continuity cannot be read/g)).toHaveLength(1);
    expect(logged()).not.toContain("private words");
    f.state.free = 50e9;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.exit).toHaveBeenCalledOnce();
  });

  it("does not wait for a folder that is not there, because a start makes it", async () => {
    const f = relay();
    f.state.free = "ENOENT";
    f.start();
    f.fail(sqlite(10));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.exit).toHaveBeenCalledOnce();
  });

  it("names the second full disk once the first has room", async () => {
    const f = relay();
    f.state.data = 0;
    f.state.free = 0;
    f.start();
    f.fail(sqlite(13));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(logged()).not.toContain("/continuity");
    f.state.data = 50e9;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(logged().match(/\/continuity has 0 MB free/g)).toHaveLength(1);
    expect(f.exit).not.toHaveBeenCalled();
  });

  it.each([
    ["another writer", new RelayHistoryChangedError("changed"), /Find and stop any other relay/],
    ["a damaged database", sqlite(11), /self-host-recovery/],
    ["a damaged database, extended code", sqlite(267), /self-host-recovery/],
    ["a file that is not a database", sqlite(26), /self-host-recovery/],
  ])("stays stopped after %s", async (_name, error, words) => {
    const f = relay();
    f.start();
    f.fail(error);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.exit).not.toHaveBeenCalled();
    expect(logged()).toMatch(words);
  });

  it("leaves a normal shutdown alone, before or during the wait", async () => {
    const closed = relay();
    closed.start();
    closed.fail();
    const waiting = relay();
    waiting.start();
    waiting.fail(sqlite(10));
    waiting.state.shuttingDown = true;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(closed.exit).not.toHaveBeenCalled();
    expect(waiting.exit).not.toHaveBeenCalled();
  });

  it("sees a write that failed before it started", async () => {
    const f = relay();
    f.fail(sqlite(10));
    f.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.exit).toHaveBeenCalledOnce();
  });
});
