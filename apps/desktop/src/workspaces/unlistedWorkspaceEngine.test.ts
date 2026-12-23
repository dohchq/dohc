import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { afterEach, expect, it, vi } from "vitest";
import { indexFolder } from "./unlistedWorkspaceEngine";

const pass = (over: object = {}) => ({
  settled: false,
  running: true,
  degraded: false,
  heldFiles: [],
  deferredWrites: [],
  ...over,
});
const updating = () =>
  new DaemonRefusalError(
    {
      code: "OVERLOADED",
      message: "Workspace is still updating. Try again.",
      retry: "afterBackoff",
    },
    undefined,
  );

afterEach(() => void vi.restoreAllMocks());

it("waits while the engine is still reading a large folder", async () => {
  const reconcileCapture = vi.fn(async () => pass()).mockRejectedValueOnce(updating());
  const flushCapture = vi
    .fn(async () => pass({ settled: true }))
    .mockRejectedValueOnce(updating())
    .mockResolvedValueOnce(pass());
  await indexFolder({ reconcileCapture, flushCapture });
  expect(reconcileCapture).toHaveBeenCalledTimes(2);
  expect(flushCapture).toHaveBeenCalledTimes(3);
});

it("stops when it is cancelled, and when the engine can't finish", async () => {
  const stuck = {
    reconcileCapture: async () => pass({ degraded: true }),
    flushCapture: async () => pass({ degraded: true }),
  };
  const stop = new AbortController();
  const waiting = indexFolder(stuck, stop.signal);
  stop.abort(new Error("Stopped."));
  await expect(waiting).rejects.toThrow();

  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 25_000));
  await expect(indexFolder(stuck)).rejects.toThrow("could not finish reading");

  const refused = new Error("The folder is gone.");
  await expect(
    indexFolder({ ...stuck, reconcileCapture: async () => Promise.reject(refused) }),
  ).rejects.toBe(refused);
});
