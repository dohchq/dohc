import { describe, expect, it } from "vitest";
import {
  handleRelayUnauthorized,
  readRelayChatShareLanes,
  awaitCredentialGeneration,
} from "./mainChatIpcHandlers";

describe("runtime main chat IPC boundaries", () => {
  it("rejects an identity resolved across a credential-generation change", async () => {
    let resolveIdentity!: (value: { authorUserId: string }) => void;
    const pendingIdentity = new Promise<{ authorUserId: string }>((resolve) => {
      resolveIdentity = resolve;
    });
    let generation = 1;
    const resolving = awaitCredentialGeneration({
      capturedGeneration: generation,
      currentGeneration: () => generation,
      run: () => pendingIdentity,
    });

    generation += 1;
    resolveIdentity({ authorUserId: "old-user-id" });

    await expect(resolving).rejects.toThrow("Your server session changed. Try again.");
  });
});

describe("readRelayChatShareLanes", () => {
  it("maps chat rows and scopes grants to this workspace coordinate", async () => {
    const lanes = await readRelayChatShareLanes({
      shareIdsClaimedElsewhere: new Set<string>(),
      fetchListing: () =>
        Promise.resolve({
          granted: [
            {
              shareId: "share-mine",
              workspaceId: "workspace-1",
              recipientEmail: "ana@example.com",
              revokedAtMs: null,
              selector: {
                kind: "chat",
                channelWireId: "wire-1",
              },
              access: "read-only",
              grantId: "grant-mine",
              generation: 1,
            },
            {
              shareId: "share-elsewhere",
              workspaceId: "remote-2",
              recipientEmail: "bo@example.com",
              revokedAtMs: null,
              selector: { kind: "chat", channelWireId: "wire-2" },
              access: "read-write",
            },
            { shareId: "share-doc", workspaceId: "workspace-1", selector: { kind: "document" } },
          ],
          received: [
            {
              shareId: "share-in",
              granterEmail: "owner@example.com",
              selector: { kind: "chat", channelWireId: "wire-in" },
              access: "read-write",
            },
            // A group is an invitation to its channel; the folder follows.
            {
              shareId: "share-group",
              granterEmail: "owner@example.com",
              selector: {
                kind: "group",
                channelWireId: "wire-group",
                paths: ["team"],
                versionId: null,
              },
              access: "read-only",
            },
            { shareId: "share-other", selector: { kind: "document" } },
          ],
        }),
      workspaceId: "workspace-1",
    });
    expect(lanes).toEqual({
      state: "answered",
      granted: [
        {
          shareId: "share-mine",
          channelWireId: "wire-1",
          access: "read-only",
          recipientEmail: "ana@example.com",
          revokedAtMs: null,
        },
      ],
      received: [
        {
          shareId: "share-in",
          channelWireId: "wire-in",
          access: "read-write",
          granterEmail: "owner@example.com",
        },
        {
          shareId: "share-group",
          channelWireId: "wire-group",
          access: "read-only",
          granterEmail: "owner@example.com",
        },
      ],
      removed: [],
    });
  });
});

// A relay 401 acts if and only if it belongs to the current credentials, and
// then it acts completely: memory, broadcast, persistent store — in that
// order, so views re-scope immediately and a restart cannot read the dead
// token back into a false connected state.
describe("handleRelayUnauthorized", () => {
  const sessionA = {
    serverUrl: "https://cloud.dohc.test",
    userId: "user-1",
    token: "token-a",
  };
  it("does not act on a rotated token of the same account", async () => {
    const steps: string[] = [];
    const acted = await handleRelayUnauthorized({
      requestCredentials: sessionA,
      currentCredentials: { ...sessionA, token: "token-a-rotated" },
      clearCachedCredentials: () => steps.push("clear"),
      notifySessionChanging: () => steps.push("notify changing"),
      notifyCloudSessionChanged: () => steps.push("notify ready"),
      invalidatePersistedSessionIf: async () => {
        steps.push("invalidate store");
      },
    });
    expect(acted).toBe(false);
    expect(steps).toEqual([]);
  });
});
