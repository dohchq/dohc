// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSyncCode } from "../../workspaces/syncCode";
import { SyncedHomesList } from "./SyncedHomesList";

const bridgeMock = { listCloudSyncedHomes: vi.fn() };
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const RELAY = "https://relay.example.test";

beforeEach(() => {
  bridgeMock.listCloudSyncedHomes.mockReset();
});
afterEach(cleanup);

describe("SyncedHomesList", () => {
  it("fills in the workspace code of the home a person picks", async () => {
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [
        { workspaceId: "home-a", name: "Studio", relayUrl: RELAY },
        { workspaceId: "home-b", name: null, relayUrl: RELAY },
        { workspaceId: "Not:A:Code", name: "Broken", relayUrl: RELAY },
      ],
    });
    const onPick = vi.fn();
    render(<SyncedHomesList onPick={onPick} />);

    const homes = await screen.findAllByTestId("synced-home");
    expect(homes.map((home) => home.textContent)).toEqual(["Studio", "home-b"]);
    fireEvent.click(homes[0]!);
    expect(onPick).toHaveBeenCalledWith(buildSyncCode({ workspaceId: "home-a", relayUrl: RELAY }));
  });

  it("shows nothing when the server can't list homes", async () => {
    const failed = Promise.reject(new Error("offline"));
    bridgeMock.listCloudSyncedHomes.mockReturnValue(failed);
    render(<SyncedHomesList onPick={vi.fn()} />);
    await failed.catch(() => undefined);
    expect(screen.queryByTestId("synced-homes")).toBeNull();
  });
});
