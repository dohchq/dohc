import { describe, expect, it } from "vitest";
import { devToolsEnabled, devToolsGranted, devToolsPreloadArguments } from "./devToolsIpc";

describe("dev tools ipc", () => {
  it("is double-gated on the env flag and an unpackaged build", () => {
    expect(devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: false })).toBe(true);
    expect(devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: true })).toBe(false);
    expect(devToolsEnabled({}, { isPackaged: false })).toBe(false);
  });

  it("hands the preload main's decision, never the env var", () => {
    const packaged = devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: true });
    expect(devToolsGranted(devToolsPreloadArguments(packaged))).toBe(false);
    const unpackaged = devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: false });
    expect(devToolsGranted(["electron", ...devToolsPreloadArguments(unpackaged)])).toBe(true);
    expect(devToolsGranted(["electron", "--other"])).toBe(false);
  });
});
