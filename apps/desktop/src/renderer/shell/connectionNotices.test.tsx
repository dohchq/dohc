// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COPY_FAILURE } from "../ui/CopyButton";
import { ConnectionNotices } from "./connectionNotices";
import { type ReportShellFailure } from "./useShellError";

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    getUpdateState: () => new Promise(() => {}),
    onUpdateState: () => () => {},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const notice = {
  id: "connect",
  message: "dohc could not reach this server.",
  copy: { report: "Error: dohc could not reach this server." },
  atMs: 1_000,
  canRetry: true,
  seen: false,
};

it("reports a copy refused from a notice to the owner it was given", async () => {
  const user = userEvent.setup();
  const refusal = new Error("Document is not focused.");
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(refusal);
  const reportFailure = vi.fn<ReportShellFailure>();
  render(
    <ConnectionNotices
      notices={[notice]}
      reportFailure={reportFailure}
      onRetry={() => undefined}
      onHide={() => undefined}
      onDismiss={() => undefined}
    />,
  );

  await user.click(
    within(screen.getByTestId("workspace-shell-error")).getByRole("button", { name: "Details" }),
  );
  await user.click(
    within(screen.getByTestId("workspace-shell-error")).getByRole("button", {
      name: "Copy details",
    }),
  );
  expect(reportFailure).toHaveBeenCalledWith({
    message: `${COPY_FAILURE} Document is not focused.`,
    cause: refusal,
    retry: expect.any(Function),
  });
});
