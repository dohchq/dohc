import { describe, expect, it, vi } from "vitest";
import { runLaunchEntry, type LaunchFailure } from "./launchEntry";

function fixture(options: { unfinished?: number; loadMain?: () => Promise<unknown> }) {
  const log: string[] = [];
  const dependencies = {
    argv: ["dohc.exe"],
    acquireLock: vi.fn(() => {
      log.push("lock");
      return true;
    }),
    markerPath: "/profile/dohc-launch.json",
    beginLaunch: vi.fn(() => {
      log.push("count");
      return {
        unfinished: options.unfinished ?? 0,
        checked: false,
        grantCheckedRelaunch: () => "saved-pass",
      };
    }),
    loadMain: vi.fn(
      options.loadMain ??
        (async () => {
          log.push("main");
        }),
    ),
    reportFailure: vi.fn(async (_error: unknown) => {
      log.push("report");
    }),
    checkForUpdate: vi.fn(async (failure: LaunchFailure) => {
      log.push(`check:${failure}`);
      return false;
    }),
    quit: vi.fn(() => {
      log.push("quit");
    }),
    relaunchChecked: vi.fn(() => {
      log.push("relaunch");
    }),
  };
  return { log, dependencies, run: () => runLaunchEntry(dependencies) };
}

describe("launch entry", () => {
  it("checks for a newer build instead of loading main after two unfinished launches", async () => {
    const f = fixture({ unfinished: 2 });
    const { recovery } = await f.run();
    await recovery;
    expect(f.dependencies.loadMain).not.toHaveBeenCalled();
    expect(f.dependencies.relaunchChecked).toHaveBeenCalledWith("saved-pass");
    expect(f.log).toEqual(["lock", "count", "check:unfinished-launch", "relaunch"]);
  });

  it("reports a main module that fails to load, checks for a newer build, then quits", async () => {
    const failure = new Error("Cannot find module './main-abc.js'");
    const f = fixture({
      loadMain: async () => {
        throw failure;
      },
    });
    const { recovery } = await f.run();
    await recovery;
    expect(f.dependencies.reportFailure).toHaveBeenCalledWith(failure);
    expect(f.log).toEqual(["lock", "count", "report", "check:startup", "quit"]);
  });
});
