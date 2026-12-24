import { describe, expect, it, vi } from "vitest";

describe("electron updater configuration", () => {
  // patches/electron-updater@6.8.9.patch: upstream asks again after a cancelled prompt and then reports success.
  it("installs a .deb under one password prompt and never lets apt-get remove a package", async () => {
    const { DebUpdater } = await import("electron-updater");
    const commands: string[][] = [];
    const cancelled = (command: string[]) => {
      commands.push(command);
      throw new Error("Command pkexec exited with code 126");
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(() =>
      DebUpdater.installWithCommandRunner("dpkg", "/tmp/dohc.deb", cancelled, logger),
    ).toThrow("126");
    expect(commands).toEqual([
      [
        "dpkg",
        "-i",
        "/tmp/dohc.deb",
        "||",
        "(",
        "apt-get",
        "install",
        "-f",
        "-y",
        "--no-remove",
        "&&",
        "dpkg",
        "-i",
        "/tmp/dohc.deb",
        ")",
      ],
    ]);
  });
});
