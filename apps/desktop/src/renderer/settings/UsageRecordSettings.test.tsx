// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const EMPTY: Readable = {
  ...RECORD,
  since: "2026-10-07",
  incompleteDays: 0,
  rows: ROWS.map((r) => ({
    ...r,
    lastUsed: null,
    doors: {
      ...r.doors,
      renderer: { ...r.doors.renderer, count: 0 },
      cli: { ...r.doors.cli, count: 0 },
    },
  })),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const bridge = {
  readUsageRecord: vi.fn(
    async (_payload: Record<string, never>): Promise<UsageRecordResult> => RECORD,
  ),
  clearUsageRecord: vi.fn(async (_payload: Record<string, never>) => undefined),
  setUsageRecordEnabled: vi.fn(async (_payload: { enabled: boolean }) => undefined),
  startUsageRecord: vi.fn(async (_payload: Record<string, never>) => undefined),
  restoreUsageRecord: vi.fn(async (_payload: Record<string, never>) => undefined),
};
const writeText = vi.fn(async (_text: string) => undefined);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 7, 12));
  for (const mock of Object.values(bridge)) mock.mockClear();
  bridge.readUsageRecord.mockImplementation(async () => RECORD);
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

  it("confirms Clear first, offers Copy in the confirm, and clears only on confirm", async () => {
    render(<UsageRecordSettings />);
    fireEvent.click(await screen.findByTestId("usage-record-clear"));
    const confirm = screen.getByTestId("usage-record-clear-confirm");
    expect(screen.getByRole("dialog", { name: "Clear the usage record?" }).contains(confirm)).toBe(
      true,
    );
    expect(confirm.textContent).toContain("Clear the usage record?");
    expect(confirm.textContent).toContain("This cannot be undone.");
    fireEvent.click(within(confirm).getByTestId("usage-record-clear-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(usageRecordText(RECORD)));
    expect(bridge.clearUsageRecord).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("usage-record-clear-cancel"));
    expect(screen.queryByTestId("usage-record-clear-confirm")).toBeNull();
    expect(bridge.clearUsageRecord).not.toHaveBeenCalled();

    bridge.readUsageRecord.mockResolvedValueOnce(EMPTY);
    fireEvent.click(screen.getByTestId("usage-record-clear"));
    fireEvent.click(screen.getByTestId("usage-record-clear-action"));
    await waitFor(() => expect(bridge.clearUsageRecord).toHaveBeenCalledWith({}));
    expect(await screen.findByTestId("usage-record-empty")).toBeTruthy();
  });

  it("drops a read or a failure that answers after Privacy closed", async () => {
    const onError = vi.fn();
    const late = deferred<UsageRecordResult>();
    bridge.readUsageRecord.mockImplementationOnce(() => late.promise);
    const first = render(<UsageRecordSettings onError={onError} />);
    first.unmount();
    await act(async () => late.resolve(RECORD));
    const failing = deferred<UsageRecordResult>();
    bridge.readUsageRecord.mockImplementationOnce(() => failing.promise);
    const second = render(<UsageRecordSettings onError={onError} />);
    second.unmount();
    await act(async () => failing.reject(new Error("late")));
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByTestId("usage-record")).toBeNull();
  });
});
