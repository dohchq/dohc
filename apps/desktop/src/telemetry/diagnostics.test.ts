import { describe, expect, it, vi } from "vitest";
import { DIAGNOSTICS_MAX_CHARS } from "../ipc/bridgeContract";
import type { CrashFacts } from "../crashReports/crashReport";
import { diagnosticsText, saveDiagnostics } from "./diagnostics";

const FACTS: CrashFacts = {
  atMs: Date.UTC(2026, 9, 7, 9, 0, 0),
  version: "1.2.3",
  channel: "latest",
  packaged: true,
  system: "Windows_NT 10.0.22631",
  arch: "x64",
  electron: "43.3.0",
  uptimeSeconds: 42,
};
const BOTH = { usage: true, errors: true };

describe("diagnostics", () => {
  it("stays within its bound", () => {
    const text = diagnosticsText({
      facts: FACTS,
      available: BOTH,
      privacy: { usageReports: true, errorReports: true },
      crashReport: "x".repeat(DIAGNOSTICS_MAX_CHARS),
    });
    expect(text.length).toBe(DIAGNOSTICS_MAX_CHARS);
  });

  it("saves the text where the person chose, and nothing when they cancel", async () => {
    const writeFile = vi.fn(async () => undefined);
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: "/chosen/diagnostics.txt",
    }));
    expect(
      await saveDiagnostics(
        { showSaveDialog, writeFile, defaultPath: "/docs/dohc-diagnostics.txt" },
        "text",
      ),
    ).toBe(true);
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "/docs/dohc-diagnostics.txt" }),
    );
    expect(writeFile).toHaveBeenCalledWith("/chosen/diagnostics.txt", "text");

    writeFile.mockClear();
    expect(
      await saveDiagnostics(
        {
          showSaveDialog: async () => ({ canceled: true }),
          writeFile,
          defaultPath: "/docs/dohc-diagnostics.txt",
        },
        "text",
      ),
    ).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
