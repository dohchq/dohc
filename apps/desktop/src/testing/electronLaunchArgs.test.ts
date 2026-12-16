import { describe, expect, it } from "vitest";
import { windowsAppUserModelId } from "../systemThemeIcon";
import { electronLaunchArgs } from "./electronLaunchArgs";

const MAIN = "C:/repo/apps/desktop/dist/main/main.js";

describe("electronLaunchArgs", () => {
  it("keeps an isolated Windows launch separate from the installed profile and taskbar group", () => {
    const args = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "C:/temp/dohc-desktop-e2e-ab12/electron-user-data",
      platform: "win32",
    });
    expect(args).toContain("--user-data-dir=C:/temp/dohc-desktop-e2e-ab12/electron-user-data");
    expect(args).toContain("--dohc-isolated-test");
    const installed = windowsAppUserModelId(["dohc.exe"]);
    expect(installed).toBe("app.dohc.desktop");
    expect(windowsAppUserModelId(args)).not.toBe(installed);
  });

  // Two concurrent runs must not share a user data dir: that directory is what
  // Electron keys its single-instance lock on, so a shared one makes the second
  // app quit at launch.
  it("gives two runs different user data dirs", () => {
    const first = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "/tmp/dohc-desktop-e2e-aaa/electron-user-data",
      platform: "linux",
    });
    const second = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "/tmp/dohc-desktop-e2e-bbb/electron-user-data",
      platform: "linux",
    });
    const dirOf = (args: string[]) => args.find((arg) => arg.startsWith("--user-data-dir="));
    expect(dirOf(first)).toBeDefined();
    expect(dirOf(first)).not.toBe(dirOf(second));
  });

  it("keeps the app entry last so Electron still runs it", () => {
    const args = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "/tmp/dohc/electron-user-data",
      platform: "linux",
    });
    expect(args.at(-1)).toBe(MAIN);
    expect(args.filter((arg) => !arg.startsWith("--"))).toEqual([MAIN]);
  });

  it("places a test's own switches before the entry", () => {
    const args = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "/tmp/dohc/electron-user-data",
      switches: ["--disable-gpu"],
      platform: "linux",
    });
    expect(args).toContain("--disable-gpu");
    expect(args.at(-1)).toBe(MAIN);
  });

  it("keeps --no-sandbox on linux only", () => {
    const linux = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "/tmp/dohc/electron-user-data",
      platform: "linux",
    });
    const windows = electronLaunchArgs({
      mainEntry: MAIN,
      userDataDir: "C:/temp/dohc/electron-user-data",
      platform: "win32",
    });
    expect(linux).toContain("--no-sandbox");
    expect(windows).not.toContain("--no-sandbox");
  });
});
