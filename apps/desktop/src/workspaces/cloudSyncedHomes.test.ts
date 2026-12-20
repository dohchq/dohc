import { describe, expect, it } from "vitest";
import { RelayUnauthorizedError } from "@dohc/workspace-contracts/relay";
import { listCloudSyncedHomes } from "./cloudSyncedHomes";

const RELAY = "https://relay.example.test";

function relay(status: number, body: unknown, seen: string[] = []) {
  return {
    baseUrl: `${RELAY}/`,
    token: "token-1",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
      return Response.json(body, { status });
    }) as typeof fetch,
  };
}

describe("listCloudSyncedHomes", () => {
  it("lists only owned homes this computer can open and hasn't opened yet", async () => {
    const seen: string[] = [];
    const homes = await listCloudSyncedHomes({
      relay: relay(
        200,
        {
          workspaces: [
            {
              workspaceId: "home-a",
              name: "Studio",
              role: "owner",
              canOpen: true,
              showOnPhone: true,
            },
            { workspaceId: "home-b", name: null, role: "owner", canOpen: true, showOnPhone: false },
            {
              workspaceId: "here",
              name: "Already open",
              role: "owner",
              canOpen: true,
              showOnPhone: true,
            },
            {
              workspaceId: "joined",
              name: "Team",
              role: "member",
              canOpen: true,
              showOnPhone: true,
            },
            {
              workspaceId: "locked",
              name: "Old",
              role: "owner",
              canOpen: false,
              showOnPhone: true,
            },
          ],
        },
        seen,
      ),
      localWorkspaceIds: new Set(["here"]),
    });

    expect(seen).toEqual([`${RELAY}/sync/account/workspaces Bearer token-1`]);
    expect(homes).toEqual([
      { workspaceId: "home-a", name: "Studio", relayUrl: `${RELAY}/` },
      { workspaceId: "home-b", name: null, relayUrl: `${RELAY}/` },
    ]);
  });

  it("reports a session the relay no longer accepts", async () => {
    await expect(
      listCloudSyncedHomes({ relay: relay(401, {}), localWorkspaceIds: new Set() }),
    ).rejects.toBeInstanceOf(RelayUnauthorizedError);
  });

  it("offers unfinished downloads only alongside an openable owned home", async () => {
    const homes = await listCloudSyncedHomes({
      relay: relay(200, {
        workspaces: [
          { workspaceId: "studio", name: "Studio", role: "owner", canOpen: true },
          { workspaceId: "team", name: "Team", role: "member", canOpen: true },
          { workspaceId: "old", name: "Old", role: "owner", canOpen: false },
        ],
      }),
      localWorkspaceIds: new Set(["studio", "team", "old"]),
      pendingRoots: new Map([
        ["studio", "/home/sam/Studio"],
        ["team", "/home/sam/Team"],
        ["old", "/home/sam/Old"],
      ]),
    });
    expect(homes).toEqual([
      {
        workspaceId: "studio",
        name: "Studio",
        relayUrl: `${RELAY}/`,
        pendingRoot: "/home/sam/Studio",
      },
    ]);
  });
});
