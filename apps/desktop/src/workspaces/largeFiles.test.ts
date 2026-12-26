import { expect, it, vi } from "vitest";
import { createLargeFiles } from "./largeFiles";

const MB = 1024 * 1024;
const home = { rootPath: "/home" };
const film = { path: "film.mp4", bytes: 40 * MB };

function setup(answer = true) {
  const state = { enabled: false, paths: [] as string[] };
  const ask = vi.fn(async (_window: string) => answer);
  const track = vi.fn(
    async (
      _home: typeof home,
      input: { path: string; upgrade: boolean },
      _signal: AbortSignal | undefined,
    ) => {
      state.enabled = true;
      state.paths.push(input.path);
    },
  );
  const read = vi.fn(async (_home: typeof home, _signal?: AbortSignal) => state);
  const large = createLargeFiles({ read, track, ask });
  return { ask, read, track, large };
}

it("asks once for the files of one drop, and not again for placing them", async () => {
  const { ask, track, large } = setup();
  await expect(large.allow(home, "window")).resolves.toBe(true);
  large.copied(home, ["film.mp4", "b.mp4"]);
  await Promise.all([
    large.keep(home, film, "window"),
    large.keep(home, { ...film, path: "b.mp4" }, "window"),
  ]);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(track.mock.calls.map(([, input]) => input.path)).toEqual(["film.mp4", "b.mp4"]);
  await large.keep(home, film, "window");
  expect(track).toHaveBeenCalledTimes(2);
});

it("changes nothing when the person says no", async () => {
  const { track, large } = setup(false);
  await expect(large.keep(home, film, "window")).rejects.toThrow(
    "film.mp4 is over 10 MB and was not added.",
  );
  expect(track).not.toHaveBeenCalled();
});

it("waits for a first recording only to place a file, and not once the person leaves", async () => {
  const { ask, read, track, large } = setup();
  await large.allow(home, "window");
  expect(read).toHaveBeenLastCalledWith(home, undefined);
  ask.mockClear();
  const leaving = new AbortController();
  read.mockImplementationOnce(
    (_home, signal) =>
      new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      ),
  );
  const kept = large.keep(home, film, "window", leaving.signal);
  leaving.abort(new Error("left"));
  await expect(kept).rejects.toThrow("left");
  expect(ask).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
});

it("refuses a file over the limit without asking", async () => {
  const { ask, large } = setup();
  await expect(large.keep(home, { ...film, bytes: 80 * MB }, "window")).rejects.toThrow(
    "film.mp4 is 80.0 MB, and dohc can place or link files up to 64 MB. Make it smaller, then add it.",
  );
  await expect(large.keep(home, { path: "log.txt", bytes: 11 * MB }, "window")).rejects.toThrow(
    "text files up to 10 MB",
  );
  expect(ask).not.toHaveBeenCalled();
});

it("places a synced file that grew too large as it is, without tracking it", async () => {
  const { track, large } = setup();
  track.mockRejectedValue(new Error("large-file-replaces-synced"));
  await expect(large.keep(home, film, "window")).resolves.toBeUndefined();
  expect(track).toHaveBeenCalledTimes(1);
  track.mockRejectedValue(new Error("large-file-unreadable"));
  await expect(large.keep(home, film, "window")).rejects.toThrow("large-file-unreadable");
});
