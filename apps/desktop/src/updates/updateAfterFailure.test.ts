import { describe, expect, it, vi } from "vitest";
import { createUpdateAfterFailure, type UpdateFailure } from "./updateAfterFailure";

// The feed finds 2.0.0. `downloaded` is an update already on disk before the
// check, which installs without asking to download it.
function check(failure: UpdateFailure, downloaded = false) {
  const confirmDownload = vi.fn(async () => true);
  const confirmRestart = vi.fn(async () => true);
  const install = vi.fn(async () => ({ accepted: true }));
  const run = createUpdateAfterFailure({
    controller: async () => ({
      awaitUpdate: async (_bounds, confirm, downloading) => {
        if (!downloaded && !(await confirm("2.0.0"))) return null;
        downloading?.("2.0.0");
        return "2.0.0";
      },
    }),
    confirmDownload,
    showDownloading: async (_failure, _version, signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve())),
    confirmRestart,
    install,
  });
  return { run: () => run(failure), confirmDownload, confirmRestart, install };
}

describe("an update after a failure", () => {
  it.each(["startup", "unfinished-launch"] as const)(
    "restarts into the update the person chose to download when dohc could not start (%s)",
    async (failure) => {
      const update = check(failure);
      expect(await update.run()).toBe(true);
      expect(update.confirmDownload).toHaveBeenCalledOnce();
      expect(update.confirmRestart).not.toHaveBeenCalled();
      expect(update.install).toHaveBeenCalledOnce();
    },
  );

  it.each(["startup", "unfinished-launch"] as const)(
    "still asks before restarting into an update downloaded before this check (%s)",
    async (failure) => {
      const update = check(failure, true);
      update.confirmRestart.mockResolvedValueOnce(false);
      expect(await update.run()).toBe(false);
      expect(update.confirmDownload).not.toHaveBeenCalled();
      expect(update.confirmRestart).toHaveBeenCalledExactlyOnceWith(failure, "2.0.0");
      expect(update.install).not.toHaveBeenCalled();
    },
  );

  it.each(["window-crash", "window-load"] as const)(
    "asks before restarting after a window failure, where work may be open (%s)",
    async (failure) => {
      const update = check(failure);
      expect(await update.run()).toBe(true);
      expect(update.confirmDownload).toHaveBeenCalledOnce();
      expect(update.confirmRestart).toHaveBeenCalledExactlyOnceWith(failure, "2.0.0");
    },
  );
});
