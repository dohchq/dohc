// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentLinkAppMenu, agentLinkSetups } from "./agentLinkApps";
import { ShellErrorReporter, type ReportShellFailure } from "./shell/useShellError";

const SHARE = "https://relay.test:8443/mcp/s/abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_6";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  ["a quote", "https://relay.test/mcp/agent/w/it's"],
  ["a space written as %20", "https://relay.test/mcp/agent/w/my%20notes"],
  ["a command separator", "https://relay.test/mcp/agent/w/a;b"],
  ["a subshell", "https://relay.test/mcp/agent/w/$(id)"],
  ["an IPv6 host", "https://[::1]:8443/mcp/agent/w/ws-1"],
  ["a tilde, which zsh can read as a pattern", "https://relay.test/mcp/agent/w/a~b"],
])("gives no command for a link with %s, which a shell would not take as typed", (_what, link) => {
  expect(agentLinkSetups(link, "dohc-personal").map((setup) => setup.id)).toEqual(["grok-bot"]);
});

// userEvent installs the clipboard a test then spies on, so each test makes its user first.
function userWith(timers: "fake" | "real") {
  if (timers === "real") return userEvent.setup();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

type MenuFixture = { link: string | null; sensitive?: boolean; report?: ReportShellFailure };

function menu(props: MenuFixture) {
  return (
    <ShellErrorReporter.Provider value={props.report ?? null}>
      <AgentLinkAppMenu
        link={props.link}
        server="dohc-share"
        sensitive={
          props.sensitive
            ? {
                what: "the address for an agent",
                again: "Reset the link in Share to get a new one.",
              }
            : undefined
        }
        testId="apps"
      />
    </ShellErrorReporter.Provider>
  );
}

function renderMenu(props: MenuFixture) {
  const { rerender } = render(menu(props));
  return { rerender: (next: MenuFixture) => rerender(menu(next)) };
}

it("says a refused copy on its row and reports it without keeping a secret link to try again with", async () => {
  const user = userWith("real");
  const writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new Error("denied"));
  const report = vi.fn<ReportShellFailure>();
  renderMenu({ link: SHARE, sensitive: true, report });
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

it("never copies a link its surface has replaced when Try again comes after a failed copy", async () => {
  const user = userWith("real");
  const writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("denied"))
    .mockResolvedValue(undefined);
  const report = vi.fn<ReportShellFailure>();
  const { rerender } = renderMenu({ link: SHARE, sensitive: true, report });
  await user.click(screen.getByRole("button", { name: "Copy setup for an agent" }));
  await user.click(screen.getByTestId("apps-codex"));
  expect(report).toHaveBeenCalledTimes(1);
  const replaced = SHARE.replace(/6$/u, "7");
  rerender({ link: replaced, sensitive: true, report });
  await act(async () => report.mock.calls[0]![0].retry?.());
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith(
    `codex mcp add dohc-share --url ${replaced}\ncodex mcp login dohc-share`,
  );
  rerender({ link: null, sensitive: true, report });
  await act(async () => report.mock.calls[0]![0].retry?.());
  expect(writeText).toHaveBeenCalledTimes(2);
});
