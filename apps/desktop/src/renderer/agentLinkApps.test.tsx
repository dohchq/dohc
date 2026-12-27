// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentLinkAppMenu, agentLinkSetups } from "./agentLinkApps";
import { ShellErrorReporter, type ReportShellFailure } from "./shell/useShellError";

const SHARE = "https://relay.test:8443/mcp/s/abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_6";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("gives no command for a link with a subshell, which a shell would not take as typed", () => {
  const link = "https://relay.test/mcp/agent/w/$(id)";
  expect(agentLinkSetups(link, "dohc-personal").map((setup) => setup.id)).toEqual(["grok-bot"]);
});

it("says a refused copy on its row and reports it without keeping a secret link to try again with", async () => {
  // userEvent installs the clipboard, so set it up before spying on writeText.
  const user = userEvent.setup();
  const writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new Error("denied"));
  const report = vi.fn<ReportShellFailure>();
  render(
    <ShellErrorReporter.Provider value={report}>
      <AgentLinkAppMenu
        link={SHARE}
        server="dohc-share"
        sensitive={{
          what: "the address for an agent",
          again: "Reset the link in Share to get a new one.",
        }}
        testId="apps"
      />
    </ShellErrorReporter.Provider>,
  );
  await user.click(screen.getByRole("button", { name: "Copy setup for an agent" }));
  await user.click(screen.getByTestId("apps-grok-bot"));
  expect(screen.getByTestId("apps-grok-bot").textContent).toBe("Could not copy");
  expect(report).toHaveBeenCalledTimes(1);
  const failure = report.mock.calls[0]![0];
  expect(failure.message).toContain("dohc could not copy the address for an agent.");
  expect(failure.message).not.toContain(SHARE);
  cleanup();
  expect(writeText).toHaveBeenCalledTimes(1);
  act(() => failure.retry?.());
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(2);
  const later = report.mock.calls[1]![0];
  expect(later.retry).toBeNull();
  expect(later.message).toContain("Reset the link in Share to get a new one.");
});
