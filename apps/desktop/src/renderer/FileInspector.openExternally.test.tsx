// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { FileInspector } from "./FileInspector";
import { settleAfterUnmount } from "./FileInspector.draft-fixture";

setupFileInspectorTests();

afterEach(async () => {
  cleanup();
  await settleAfterUnmount();
  vi.unstubAllGlobals();
});

it("retries a failed recording and clears its error on workspace change", () => {
  vi.stubGlobal("dohcDesktop", {
    platform: "linux",
    onWorkspaceActivity: vi.fn(() => () => undefined),
  });
  const show = (workspaceId: string) => (
    <FileInspector workspaceId={workspaceId} path="Club/Opening.wav" />
  );
  const { rerender } = render(show("one"));
  const player = screen.getByTestId("view-audio");
  fireEvent.error(player);
  expect(screen.getByRole("alert").textContent).toContain("audio");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const retry = screen.getByLabelText("Opening.wav");
  expect(retry.getAttribute("src")).not.toBe(player.getAttribute("src"));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.error(retry);
  rerender(show("two"));
  expect(screen.getByLabelText("Opening.wav").getAttribute("src")).toContain("dohc-file://two/");
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("Read-only copy beside Open externally", () => {
  function stubBridge(readExternalOpen: DohcDesktopBridge["readExternalOpen"]) {
    const read = vi.fn(readExternalOpen);
    vi.stubGlobal("dohcDesktop", {
      platform: "linux",
      onWorkspaceActivity: vi.fn(() => () => undefined),
      openFileExternally: vi.fn(async () => undefined),
      readExternalOpen: read,
    });
    return read;
  }

  it.each([
    ["another file", "ws-1", "other.bin"],
    ["the same path in another workspace", "ws-2", "archive.bin"],
  ] as const)("never shows a late answer for one file on %s", async (_case, workspaceId, path) => {
    const late = deferred<{ readOnlyCopy: boolean }>();
    const read = stubBridge(async (input) =>
      input.workspaceId === "ws-1" && input.relativePath === "archive.bin"
        ? late.promise
        : { readOnlyCopy: false },
    );
    const { rerender } = render(<FileInspector workspaceId="ws-1" path="archive.bin" />);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());

    rerender(<FileInspector workspaceId={workspaceId} path={path} />);
    await waitFor(() => expect(read).toHaveBeenLastCalledWith({ workspaceId, relativePath: path }));
    await act(async () => {
      late.resolve({ readOnlyCopy: true });
      await late.promise;
    });
    await screen.findByRole("button", { name: "Open externally" });
    expect(screen.queryByText("Read-only copy")).toBeNull();
  });
});
