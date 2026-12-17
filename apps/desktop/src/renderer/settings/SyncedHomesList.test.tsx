// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { buildSyncCode } from "../../workspaces/syncCode";
import { SyncedHomesList } from "./SyncedHomesList";

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };
const sessionListeners = new Set<(event: SessionEvent) => void>();
const bridgeMock = {
  listCloudSyncedHomes: vi.fn(),
  onCloudSessionChanged: vi.fn((listener: (event: SessionEvent) => void) => {
    sessionListeners.add(listener);
    return () => sessionListeners.delete(listener);
  }),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const RELAY = "https://relay.example.test";
const listed = (...homes: { workspaceId: string; name: string | null }[]) => ({
  homes: homes.map((home) => ({ ...home, relayUrl: RELAY })),
});

beforeEach(() => {
  bridgeMock.listCloudSyncedHomes.mockReset();
  sessionListeners.clear();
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
    expect(onPick).toHaveBeenCalledWith(buildSyncCode({ workspaceId: "home-a", relayUrl: RELAY }));
  });

  it("shows nothing when the server can't list homes", async () => {
    const failed = Promise.reject(new Error("offline"));
    bridgeMock.listCloudSyncedHomes.mockReturnValue(failed);
    render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    await failed.catch(() => undefined);
    expect(screen.queryByTestId("synced-homes")).toBeNull();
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

  it("clears the list when this computer signs out elsewhere, and reads it again once settled", async () => {
    bridgeMock.listCloudSyncedHomes
      .mockResolvedValueOnce(listed({ workspaceId: "home-a", name: "Studio" }))
      .mockResolvedValueOnce(listed());
    render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    await screen.findByText("Studio");
    act(() => {
      for (const listener of sessionListeners) listener({ sessionKey: null, phase: "changing" });
    });
    expect(screen.queryByText("Studio")).toBeNull();
    await act(async () => {
      for (const listener of sessionListeners) listener({ sessionKey: null, phase: "ready" });
    });
    expect(bridgeMock.listCloudSyncedHomes).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("synced-homes")).toBeNull();
  });

  it("drops an in-flight read from the old account when changing fires before ready", async () => {
    const first = deferred<ReturnType<typeof listed>>();
    bridgeMock.listCloudSyncedHomes
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(listed({ workspaceId: "home-b", name: "Garage" }));
    render(<SyncedHomesList account="a" onPick={vi.fn()} />);
    act(() => {
      for (const listener of sessionListeners) listener({ sessionKey: null, phase: "changing" });
    });
    await act(async () => first.resolve(listed({ workspaceId: "home-a", name: "Studio" })));
    expect(screen.queryByText("Studio")).toBeNull();
    await act(async () => {
      for (const listener of sessionListeners) listener({ sessionKey: "b", phase: "ready" });
    });
    expect(await screen.findByText("Garage")).toBeTruthy();
    expect(screen.queryByText("Studio")).toBeNull();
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
    expect(sessionListeners.size).toBe(0);
    errors.mockRestore();
  });
});
