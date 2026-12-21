// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { buildSyncCode } from "../../workspaces/syncCode";
import { SyncedHomesList } from "./SyncedHomesList";

const bridgeMock = { listCloudSyncedHomes: vi.fn() };
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const RELAY = "https://relay.example.test";
const listed = (...homes: { workspaceId: string; name: string | null }[]) => ({
  homes: homes.map((home) => ({ ...home, relayUrl: RELAY })),
});

beforeEach(() => {
  bridgeMock.listCloudSyncedHomes.mockReset();
});
afterEach(cleanup);

describe("SyncedHomesList", () => {
  it("fills in the workspace code of the home a person picks", async () => {
    bridgeMock.listCloudSyncedHomes.mockResolvedValue(
      listed(
        { workspaceId: "home-a", name: "Studio" },
        { workspaceId: "home-b", name: null },
        { workspaceId: "Not:A:Code", name: "Broken" },
      ),
    );
    const onPick = vi.fn();
    render(<SyncedHomesList account="a" onPick={onPick} />);

    const homes = await screen.findAllByTestId("synced-home");
    expect(homes.map((home) => home.textContent)).toEqual(["Studio", "home-b"]);
    fireEvent.click(homes[0]!);
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ code: buildSyncCode({ workspaceId: "home-a", relayUrl: RELAY }) }),
    );
  });

  it("distinguishes loading, failure and an empty list, and retries in place", async () => {
    const first = deferred<ReturnType<typeof listed>>();
    bridgeMock.listCloudSyncedHomes
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(listed());
    render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("Looking for synced homes");
    await act(async () => first.reject(new Error("offline")));
    expect(screen.getByRole("alert").textContent).toContain("could not load");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No other synced homes/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridgeMock.listCloudSyncedHomes).toHaveBeenCalledTimes(2);
  });

  it("distinguishes two homes with the same name", async () => {
    bridgeMock.listCloudSyncedHomes.mockResolvedValue(
      listed({ workspaceId: "home-a", name: "Studio" }, { workspaceId: "home-b", name: "Studio" }),
    );
    const onPick = vi.fn();
    render(<SyncedHomesList account="a" onPick={onPick} />);
    fireEvent.click(await screen.findByRole("button", { name: /Studio.*home-b/ }));
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ code: buildSyncCode({ workspaceId: "home-b", relayUrl: RELAY }) }),
    );
  });

  it("clears one account's homes at once when another signs in, and lists the new account's", async () => {
    bridgeMock.listCloudSyncedHomes.mockResolvedValueOnce(
      listed({ workspaceId: "home-a", name: "Studio" }),
    );
    const { rerender } = render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    await screen.findByText("Studio");

    const second = deferred<ReturnType<typeof listed>>();
    bridgeMock.listCloudSyncedHomes.mockReturnValueOnce(second.promise);
    rerender(<SyncedHomesList account="b" onPick={vi.fn()} />);
    expect(screen.queryByText("Studio")).toBeNull();
    await act(async () => second.resolve(listed({ workspaceId: "home-b", name: "Garage" })));
    expect(screen.getByText("Garage")).toBeTruthy();
  });

  it("paints nothing when the list answers after the page closed", async () => {
    const late = deferred<ReturnType<typeof listed>>();
    bridgeMock.listCloudSyncedHomes.mockReturnValue(late.promise);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { unmount } = render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    unmount();
    await act(async () => late.resolve(listed({ workspaceId: "home-a", name: "Studio" })));
    expect(screen.queryByText("Studio")).toBeNull();
    expect(errors).not.toHaveBeenCalled();

    errors.mockRestore();
  });
});
