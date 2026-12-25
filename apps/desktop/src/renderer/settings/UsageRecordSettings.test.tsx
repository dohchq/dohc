// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRecordResult, UsageRecordRow } from "../../ipc/bridgeContract";
import { UsageRecordSettings, usageRecordText } from "./UsageRecordSettings";

type Readable = Extract<UsageRecordResult, { status: "readable" }>;
const cell = (count: number, counted = true) => ({ count, counted });
function row(
  capabilityId: string,
  label: string,
  doors: Partial<UsageRecordRow["doors"]>,
  lastUsed: string | null = null,
): UsageRecordRow {
  return {
    capabilityId,
    label,
    lastUsed,
    doors: {
      renderer: cell(0, false),
      cli: cell(0, false),
      mcp: cell(0, false),
      automation: cell(0, false),
      ...doors,
    },
  };
}
const ROWS = [
  row(
    "version.create",
    "Create a workspace version",
    { renderer: cell(3), cli: cell(1, false) },
    "2026-10-07",
  ),
  row(
    "file.kept.save",
    "Save a kept copy beside its file",
    { renderer: cell(0), cli: cell(2), mcp: cell(0) },
    "2026-10-06",
  ),
  row("chat.export", "Export a chat", {}),
  row("version.merge", "Merge a workspace version", { renderer: cell(0) }),
];
const RECORD: Readable = {
  status: "readable",
  enabled: true,
  file: "C:\\Users\\a\\AppData\\Roaming\\dohc\\dohc-usage.json",
  since: "2026-09-12",
  incompleteDays: 1,
  rows: ROWS,
  setAside: null,
};

const bridge = {
  readUsageRecord: vi.fn(async (): Promise<UsageRecordResult> => RECORD),
};
const writeText = vi.fn(async (_text: string) => undefined);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 7, 12));
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  window.dohcDesktop = bridge as unknown as typeof window.dohcDesktop;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.dohcDesktop;
});

describe("usage record in Privacy", () => {
  it("copies the rows and coverage only, with no path", async () => {
    render(<UsageRecordSettings />);
    fireEvent.click(await screen.findByTestId("usage-record-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]![0];
    expect(text).toBe(usageRecordText(RECORD));
    expect(text).toBe(
      [
        "dohc usage record",
        "Counting: on",
        "Since 2026-09-12. Partly counted days: 1.",
        "Capability\tdohc\tCLI\tMCP\tAutomation\tLast used",
        "version.create\t3\t1 (not counted by this version)\tnot counted\tnot counted\t2026-10-07",
        "file.kept.save\t0\t2\t0\tnot counted\t2026-10-06",
        "chat.export\tnot counted\tnot counted\tnot counted\tnot counted\t",
        "version.merge\t0\tnot counted\tnot counted\tnot counted\t",
      ].join("\n"),
    );
    expect(text).not.toContain("AppData");
    expect(text).not.toContain("Create a workspace version");
  });
});
