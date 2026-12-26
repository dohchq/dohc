import { describe, expect, it, vi } from "vitest";
import { createUpdateAfterFailure, type UpdateFailure } from "./updateAfterFailure";

// The feed finds 2.0.0.
function check(failure: UpdateFailure) {
  const confirmDownload = vi.fn(async () => true);
  const confirmRestart = vi.fn(async () => true);
  const install = vi.fn(async () => ({ accepted: true }));
  const run = createUpdateAfterFailure({
    controller: async () => ({
      awaitUpdate: async (_bounds, confirm, downloading) => {
        if (!(await confirm("2.0.0"))) return null;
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
  it("restarts into the update the person chose to download when dohc could not start", async () => {
    const update = check("startup");
    expect(await update.run()).toBe(true);
    expect(update.confirmDownload).toHaveBeenCalledOnce();
    expect(update.confirmRestart).not.toHaveBeenCalled();
    expect(update.install).toHaveBeenCalledOnce();
  });

  it("asks before restarting after a window failure, where work may be open", async () => {
    const update = check("window-crash");
    expect(await update.run()).toBe(true);
    expect(update.confirmDownload).toHaveBeenCalledOnce();
    expect(update.confirmRestart).toHaveBeenCalledExactlyOnceWith("window-crash", "2.0.0");
  });
});
