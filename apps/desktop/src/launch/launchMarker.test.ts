import { afterEach, describe, expect, it, vi } from "vitest";
import { runLaunchEntry } from "./launchEntry";
import { openLaunchMarker, type MarkerFileSystem } from "./launchMarker";

const PATH = "/profile/dohc-launch.json";

function memoryFs(initial?: string) {
  const files = new Map<string, string>(initial === undefined ? [] : [[PATH, initial]]);
  const fs: MarkerFileSystem = {
    readFileSync: (path) => {
      const content = files.get(path);
      if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return content;
    },
    writeFileSync: (path, data) => {
      files.set(path, data);
    },
    rmSync: (path) => {
      files.delete(path);
    },
  };
  return {
    fs,
    read: (): unknown => {
      const content = files.get(PATH);
      return content === undefined ? undefined : JSON.parse(content);
    },
  };
}

const open = (fs: MarkerFileSystem, pass: string | null = null, version = "1.0.0") =>
  openLaunchMarker(PATH, version, pass, fs);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("launch marker", () => {
  it("counts launches in a row that never finished", () => {
    const disk = memoryFs();
    expect(open(disk.fs).unfinished).toBe(0);
    expect(disk.read()).toEqual({ version: "1.0.0", unfinished: 1 });
    expect(open(disk.fs).unfinished).toBe(1);
    expect(open(disk.fs).unfinished).toBe(2);
    expect(disk.read()).toEqual({ version: "1.0.0", unfinished: 3 });
  });

  it("lets one relaunch skip the check, once, and only with the pass it was given", () => {
    const disk = memoryFs(JSON.stringify({ version: "1.0.0", unfinished: 2 }));
    const checking = open(disk.fs);
    const pass = checking.grantCheckedRelaunch();
    // The checking process never loaded main, so it does not count.
    expect(disk.read()).toEqual({ version: "1.0.0", unfinished: 2, checked: pass });

    const forged = memoryFs(JSON.stringify({ version: "1.0.0", unfinished: 2, checked: pass }));
    expect(open(forged.fs, "made-up").checked).toBe(false);
    expect(open(forged.fs, null).checked).toBe(false);

    const relaunch = open(disk.fs, pass);
    expect(relaunch).toMatchObject({ unfinished: 2, checked: true });
    expect(disk.read()).toEqual({ version: "1.0.0", unfinished: 3 });
    expect(open(disk.fs, pass).checked).toBe(false);
  });

  it("treats an unreadable marker as no unfinished launches", () => {
    expect(open(memoryFs("not json").fs).unfinished).toBe(0);
  });

  it.each(["all writes", "only the pass"])(
    "loads main without a relaunch loop when the marker refuses %s",
    async (failure) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { fs } = memoryFs(JSON.stringify({ version: "1.0.0", unfinished: 2 }));
      const write = fs.writeFileSync;
      fs.writeFileSync = (path, data) => {
        if (failure === "all writes" || JSON.parse(data).checked) throw new Error("read-only");
        write(path, data);
      };
      const loadMain = vi.fn(async () => {});
      const checkForUpdate = vi.fn(async () => false);
      const relaunchChecked = vi.fn();
      const { recovery } = await runLaunchEntry({
        argv: ["dohc.exe"],
        acquireLock: () => true,
        markerPath: PATH,
        beginLaunch: (_, pass) => open(fs, pass),
        loadMain,
        checkForUpdate,
        relaunchChecked,
        reportFailure: async () => {},
        quit: vi.fn(),
      });
      await recovery;
      expect(loadMain).toHaveBeenCalledTimes(1);
      expect(checkForUpdate).not.toHaveBeenCalled();
      expect(relaunchChecked).not.toHaveBeenCalled();
    },
  );

  it("never stops a launch when the profile cannot be written", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const disk = memoryFs();
    disk.fs.writeFileSync = () => {
      throw new Error("read-only profile");
    };
    disk.fs.rmSync = () => {
      throw new Error("read-only profile");
    };
    const launch = open(disk.fs);
    expect(launch.unfinished).toBe(0);
    launch.finish();
    expect(logged).toHaveBeenCalledTimes(2);
  });
});
