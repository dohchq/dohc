// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { CopyField, createCopy, type CopySecret } from "./CopyButton";

const REFUSED = "Document is not focused.";
const refusal = () => new Error(REFUSED);
const LINK: CopySecret = {
  what: "the share link",
  again: "Reset the link in Share to get a new one.",
};

function retryOf(report: Mock<ReportShellFailure>, call = -1): () => void {
  const retry = report.mock.calls.at(call)?.[0].retry;
  if (!retry) throw new Error("the failure has no Try again");
  return retry;
}

beforeEach(() => {
  vi.useFakeTimers();
  // user-event's setup puts a clipboard stub on navigator for the spies.
  userEvent.setup();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function withReporter(report: ReportShellFailure, children: ReactNode) {
  return <ShellErrorReporter.Provider value={report}>{children}</ShellErrorReporter.Provider>;
}

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

describe("CopyButton after it is gone", () => {
  it("starts the write immediately and reports a synchronous clipboard failure on retry", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(() => {
      throw refusal();
    });
    const report = vi.fn<ReportShellFailure>();
    const control = createCopy({ getText: () => "note", show: vi.fn(), report: () => report });
    const copying = control.copy();
    expect(writeText).toHaveBeenCalledWith("note");
    await copying;
    control.dispose();

    await act(async () => retryOf(report)());
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ cause: refusal() }));
  });

  it("copies a secret on Try again only while its field still shows the same value", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(refusal());
    const report = vi.fn<ReportShellFailure>();
    const field = (link: string) =>
      withReporter(
        report,
        <CopyField copyTestId="copy" getText={() => link} sensitive={LINK}>
          <code>{link}</code>
        </CopyField>,
      );
    const view = render(field("https://share.example.test/s/old"));

    await click(screen.getByTestId("copy"));
    writeText.mockResolvedValue(undefined);
    await act(async () => retryOf(report)());
    expect(writeText).toHaveBeenLastCalledWith("https://share.example.test/s/old");

    writeText.mockRejectedValueOnce(refusal());
    await click(screen.getByTestId("copy"));
    const staleRetry = retryOf(report);
    view.rerender(field("https://share.example.test/s/reset"));
    writeText.mockClear();
    await act(async () => staleRetry());
    expect(writeText).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({
      message: `dohc could not copy the share link. ${REFUSED} Reset the link in Share to get a new one.`,
      cause: refusal(),
      retry: null,
    });
  });
});
