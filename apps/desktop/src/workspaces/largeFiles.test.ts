import { expect, it, vi } from "vitest";
import { canvasSizeSkip, createLargeFiles } from "./largeFiles";

const MB = 1024 * 1024;
const home = { rootPath: "/home" };
const film = { path: "film.mp4", bytes: 40 * MB };

function setup(state = { enabled: false, paths: [] as string[] }, answer = true) {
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
  const capture = vi.fn(async () => {});
  const large = createLargeFiles({ read: async () => state, track, capture, ask });
  return { ask, track, capture, large };
}

it("leaves out what a canvas can't place, and large files the person declined", () => {
  expect(canvasSizeSkip("film.mp4", 10 * MB, false)).toBeNull();
  expect(canvasSizeSkip("film.mp4", 10 * MB + 1, true)).toBeNull();
  expect(canvasSizeSkip("film.mp4", 10 * MB + 1, false)).toBe("large-declined");
  expect(canvasSizeSkip("film.mp4", 64 * MB + 1, true)).toBe("too-large-for-canvas");
  expect(canvasSizeSkip("notes.md", 10 * MB + 1, true)).toBe("too-large-text-for-canvas");
});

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
  const { track, large } = setup(undefined, false);
  await expect(large.keep(home, film, "window")).rejects.toThrow(
    "film.mp4 is over 10 MB and was not added.",
  );
  expect(track).not.toHaveBeenCalled();
});

it("asks again when the files a yes was for never came in", async () => {
  const { ask, large } = setup();
  await large.allow(home, "window");
  await large.keep(home, film, "window");
  expect(ask).toHaveBeenCalledTimes(2);
});

it("asks about a small file from the same drop once it has grown too large", async () => {
  const { ask, large } = setup();
  await large.allow(home, "window");
  large.copied(home, ["film.mp4", "clip.mp4"]);
  await large.keep(home, { path: "clip.mp4", bytes: MB }, "window");
  await large.keep(home, { path: "clip.mp4", bytes: 11 * MB }, "window");
  expect(ask).toHaveBeenCalledTimes(2);
});

it("changes nothing when the window left the workspace before the answer", async () => {
  const { ask, track, large } = setup();
  const left = new AbortController();
  ask.mockImplementationOnce(async () => {
    left.abort();
    return true;
  });
  await expect(large.keep(home, film, "window", left.signal)).rejects.toThrow();
  await expect(large.keep(home, film, "window", left.signal)).rejects.toThrow();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(track).not.toHaveBeenCalled();
});

it("does not ask about files that sync, or in a workspace that has large files", async () => {
  const { ask, track, large } = setup({ enabled: true, paths: [] });
  await large.keep(home, { path: "photo.png", bytes: 10 * MB }, "window");
  expect(track).not.toHaveBeenCalled();
  await large.keep(home, film, "window");
  expect(track).toHaveBeenCalledWith(home, { path: "film.mp4", upgrade: false }, undefined);
  expect(ask).not.toHaveBeenCalled();
});

it("lets each attempt see that the window left the workspace", async () => {
  const { track, large } = setup();
  const { signal } = new AbortController();
  await large.keep(home, film, "window", signal);
  expect(track.mock.lastCall?.[2]).toBe(signal);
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

it("says when the workspace leaves a file out of History", async () => {
  const { track, capture, large } = setup();
  track.mockRejectedValueOnce(
    Object.assign(new Error("refused"), {
      wireError: { code: "INVALID_PARAMS", message: "large-file-excluded" },
    }),
  );
  await expect(large.keep(home, { ...film, path: "renders/film.mp4" }, "window")).rejects.toThrow(
    "This workspace leaves film.mp4 out of History, so it can't go on a canvas.",
  );
  expect(capture).not.toHaveBeenCalled();
});

it("catches the engine up when a synced file has just grown too large", async () => {
  const { track, capture, large } = setup({ enabled: true, paths: [] });
  track.mockRejectedValueOnce(
    Object.assign(new Error("refused"), {
      wireError: { code: "INVALID_PARAMS", message: "large-file-replaces-synced" },
    }),
  );
  await large.keep(home, film, "window");
  expect(capture).toHaveBeenCalledTimes(1);
  expect(track).toHaveBeenCalledTimes(2);
});

it("does not try again once the window left the workspace", async () => {
  const { track, capture, large } = setup({ enabled: true, paths: [] });
  const left = new AbortController();
  track.mockRejectedValueOnce(new Error("large-file-replaces-synced"));
  capture.mockImplementationOnce(async () => left.abort());
  await expect(large.keep(home, film, "window", left.signal)).rejects.toThrow();
  expect(track).toHaveBeenCalledTimes(1);
});
