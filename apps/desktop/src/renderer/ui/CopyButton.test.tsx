// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { CopyButton, CopyField, type CopySecret } from "./CopyButton";

const REFUSED = "Document is not focused.";
const refusal = () => new Error(REFUSED);
const LINK: CopySecret = {
  what: "the share link",
  again: "Reset the link in Share to get a new one.",
};

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

// Whether a weakly held object is gone after full collections, each in a
// fresh task: a WeakRef keeps its target until the task that read it ends.
async function collected(ref: WeakRef<object>): Promise<boolean> {
  vi.useRealTimers();
  for (let pass = 0; pass < 10; pass += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    if (ref.deref() === undefined) return true;
  }
  return false;
}

function retryOf(report: Mock<ReportShellFailure>, call = -1): () => void {
  const retry = report.mock.calls.at(call)?.[0].retry;
  if (!retry) throw new Error("the failure has no Try again");
  return retry;
}

async function failThenClose(report: Mock<ReportShellFailure>): Promise<WeakRef<object>> {
  const source = { link: "https://share.example.test/s/secret" };
  const view = render(
    withReporter(report, <CopyButton getText={() => source.link} sensitive={LINK} testId="copy" />),
  );
  await click(screen.getByTestId("copy"));
  view.unmount();
  cleanup();
  return new WeakRef(source);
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

  // The notice outlives the button. What it keeps must not reach the
  // secret's source, or the credential lives on in memory behind the row.
  it("leaves a secret's source unreachable once its button is gone, while its notice remains", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(refusal());
    const report = vi.fn<ReportShellFailure>();
    const source = await failThenClose(report);
    expect(report).toHaveBeenCalledOnce();
    expect(retryOf(report)).toBeTypeOf("function");
    expect(await collected(source)).toBe(true);
  });
});
