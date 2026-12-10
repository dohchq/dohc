// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import {
  makeBridge,
  renderShell,
  SYNC_STATUS,
  WORKSPACE,
} from "./DesktopWorkspaceShell.testHarness";

afterEach(() => localStorage.clear());

it("shows one kept-copy list failure with its cause, retries, and clears it on recovery", async () => {
  const user = userEvent.setup();
  const bridge = makeBridge(Promise.resolve(null));
  let readError: string | null =
    "C:\\workspace\\.dohc\\local\\outside-write-copies\\broken.json\nInvalid JSON";
  bridge.getSyncStatus.mockImplementation(async () => ({
    ...SYNC_STATUS,
    outsideWriteCopies: [],
    outsideWriteCopyReadError: readError,
  }));
  renderShell(bridge);
  const title = "dohc could not list every kept copy";
  const message =
    "To find a copy that is not listed, look beside its file for (kept copy) in the name.";
  const toast = await screen.findByTestId("workspace-shell-error");
  expect(within(toast).getByText(title)).toBeTruthy();
  expect(within(toast).getByText(message)).toBeTruthy();
  await user.click(within(toast).getByRole("button", { name: "Details" }));
  await user.click(within(toast).getByRole("button", { name: "Copy details" }));
  expect(await navigator.clipboard.readText()).toContain(readError.replaceAll("\n", " "));
  await user.click(screen.getByTestId("notice-center-toggle"));
  const rows = () => within(screen.getByTestId("notice-center")).getAllByText(title);
  expect(rows()).toHaveLength(1);
  const refreshed = bridge.getSyncStatus.mock.calls.length;
  act(() => bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId }));
  await waitFor(() => expect(bridge.getSyncStatus.mock.calls.length).toBeGreaterThan(refreshed));
  expect(rows()).toHaveLength(1);
  const listed = bridge.listKeptCopies.mock.calls.length;
  await user.click(within(rows()[0]!.closest("li")!).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(bridge.listKeptCopies.mock.calls.length).toBeGreaterThan(listed));
  await user.click(screen.getByTestId("notice-center-toggle"));
  expect(rows()).toHaveLength(1);
  expect(within(rows()[0]!.closest("li")!).getByText(message)).toBeTruthy();
  readError = null;
  const beforeRecovery = bridge.getSyncStatus.mock.calls.length;
  act(() => bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId }));
  await waitFor(() =>
    expect(bridge.getSyncStatus.mock.calls.length).toBeGreaterThan(beforeRecovery),
  );
  await waitFor(() => expect(screen.queryByText(title)).toBeNull());
});
