import { describe, expect, it } from "vitest";
import type { CloudCredentials } from "./cloudCredentialStore";
import {
  assertSyncEnrollmentCredentials,
  assertSharedChannelMessageIdentity,
  resolveChatRelayIdentity,
  resolveShareViewRelayAuthorId,
  resolveWorkspaceRelayAuthorId,
  workspaceRemoteMatchesCredentials,
  type ChatRelayIdentityStore,
} from "./chatRelayIdentity";
import type { JoinedSharedChannel, RegistryEntry } from "./registryStore";

const joinedChannel: JoinedSharedChannel = {
  shareId: "share-1",
  channelWireId: "wire-shared",
  access: "read-write",
  granterEmail: "owner@example.com",
  relayUrl: "https://shared-relay.test",
  recipientUserId: "user-1",
};

const credentials: CloudCredentials = {
  serverUrl: "https://cloud.test",
  relayUrl: "https://shared-relay.test/",
  email: "member@example.com",
  userId: "user-1",
  token: "token",
};

function workspace(
  overrides: Partial<Pick<RegistryEntry, "workspaceId" | "remote" | "sharedChannels">> = {},
): Pick<RegistryEntry, "workspaceId" | "remote" | "sharedChannels"> {
  return {
    workspaceId: "workspace-1",
    remote: {
      serverUrl: "https://cloud.test/",
      ownerUserId: "user-1",
    },
    sharedChannels: [joinedChannel],
    ...overrides,
  };
}

const store: ChatRelayIdentityStore = {
  async findThreadChannelId({ threadId }) {
    return threadId === "thread-shared" ? "channel-shared" : "channel-local";
  },
  async getChannelWireId({ channelId }) {
    return channelId === "channel-shared" ? "wire-shared" : "wire-local";
  },
};

describe("resolveWorkspaceRelayAuthorId", () => {
  it("returns the pinned user only for matching account credentials", () => {
    expect(resolveWorkspaceRelayAuthorId(workspace(), credentials)).toBe("user-1");
    expect(
      resolveWorkspaceRelayAuthorId(workspace(), {
        ...credentials,
        serverUrl: "https://other-cloud.test",
      }),
    ).toBeUndefined();
    expect(
      resolveWorkspaceRelayAuthorId(workspace(), {
        ...credentials,
        userId: "user-2",
      }),
    ).toBeUndefined();
    expect(resolveWorkspaceRelayAuthorId(workspace(), null)).toBeUndefined();
    expect(
      resolveWorkspaceRelayAuthorId(workspace({ remote: undefined }), credentials),
    ).toBeUndefined();
  });
});

describe("persisted relay account pins", () => {
  it("rejects same-server account mismatches", () => {
    expect(workspaceRemoteMatchesCredentials(workspace().remote!, credentials)).toBe(true);
    expect(
      workspaceRemoteMatchesCredentials(
        {
          serverUrl: "https://cloud.test/",
          ownerUserId: "user-2",
        },
        credentials,
      ),
    ).toBe(false);
  });
});

describe("resolveChatRelayIdentity", () => {
  it("uses the joined channel relay identity for channel and thread targets", async () => {
    await expect(
      resolveChatRelayIdentity({
        workspace: workspace({
          remote: {
            serverUrl: "https://other-cloud.test",
            ownerUserId: "user-1",
          },
        }),
        credentials,
        store,
        target: { channelId: "channel-shared" },
      }),
    ).resolves.toEqual({ joinedChannel, authorUserId: "user-1" });

    await expect(
      resolveChatRelayIdentity({
        workspace: workspace(),
        credentials: { ...credentials, relayUrl: "https://other-relay.test" },
        store,
        target: { threadId: "thread-shared" },
      }),
    ).resolves.toEqual({ joinedChannel });

    await expect(
      resolveChatRelayIdentity({
        workspace: workspace(),
        credentials: { ...credentials, userId: "user-2" },
        store,
        target: { channelId: "channel-shared" },
      }),
    ).resolves.toEqual({ joinedChannel });
  });
});

describe("assertSharedChannelMessageIdentity", () => {
  it("requires sign-in for a joined shared-channel message", () => {
    expect(() =>
      assertSharedChannelMessageIdentity({
        joinedChannel,
        credentials: null,
        resolvedAuthorUserId: undefined,
      }),
    ).toThrowError("Sign in to your server to send a message here.");
  });
});

describe("assertSyncEnrollmentCredentials", () => {
  it("rejects a different server or account", () => {
    expect(() =>
      assertSyncEnrollmentCredentials(workspace(), {
        ...credentials,
        serverUrl: "https://other-cloud.test",
      }),
    ).toThrowError("Sign in to the server this workspace uses.");
    expect(() =>
      assertSyncEnrollmentCredentials(workspace(), {
        ...credentials,
        userId: "user-2",
      }),
    ).toThrowError("Sign in to the account that synced this workspace.");
  });
});

describe("share view chat identity", () => {
  const credentials = {
    serverUrl: "https://cloud.dohc.test",
    relayUrl: "https://relay.dohc.test",
    email: "recipient@dohc.test",
    userId: "recipient",
    token: "token",
  };

  it("writes as the signed-in account that holds the grant", () => {
    expect(
      resolveShareViewRelayAuthorId({ relayUrl: "https://relay.dohc.test" }, credentials),
    ).toBe("recipient");
    // A record with no recorded relay predates the field; the session's own
    // relay is the only one it could have come from.
    expect(resolveShareViewRelayAuthorId({}, credentials)).toBe("recipient");
  });

  it("resolves nothing when signed out or signed into another relay", () => {
    // Both answers must be undefined, and the caller must refuse rather than
    // write: a chat op with no author never replicates, so a comment written
    // here would look sent and never leave the machine.
    expect(
      resolveShareViewRelayAuthorId({ relayUrl: "https://relay.dohc.test" }, null),
    ).toBeUndefined();
    expect(
      resolveShareViewRelayAuthorId(
        { relayUrl: "https://relay.dohc.test" },
        { ...credentials, relayUrl: undefined },
      ),
    ).toBeUndefined();
    expect(
      resolveShareViewRelayAuthorId(
        { relayUrl: "https://relay.dohc.test" },
        { ...credentials, relayUrl: "https://other-relay.dohc.test" },
      ),
      "writing under a session from another relay claims an identity that relay never issued",
    ).toBeUndefined();
  });
});
