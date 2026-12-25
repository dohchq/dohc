import { describe, expect, it } from "vitest";
import type { MomentAuthor } from "./engine";
import {
  actorKeysEqual,
  createActorIssuer,
  parseActorKey,
  serializeActorKey,
  deriveLocalActor,
  deriveMomentActor,
  deriveRelayChatActor,
} from "./actorIdentity";

const identity = {
  installationId: "local:installation",
  account: { issuer: createActorIssuer("https://server.example"), userId: "alice" },
} as const;
const local = { identity, workspaceId: "workspace", origin: "renderer" } as const;
const received = { source: "received", relayIssuer: identity.account.issuer } as const;

describe("ActorKey derivation", () => {
  it("derives received chat from the verified owner and trusted issuer", () => {
    const input = {
      issuer: identity.account.issuer,
      authorUserId: "alice",
      kind: "human",
      displayName: "A label",
    } as const;
    const actor = deriveRelayChatActor(input);
    expect(actor.key).toEqual({ kind: "account", ...identity.account });
    expect(actor.assurance).toBe("relay-verified");
    expect(actor.origin).toBe("unknown");
    expect(
      deriveRelayChatActor({ ...input, issuer: createActorIssuer("https://other.example") }).key,
    ).not.toEqual(actor.key);
    const forged = { ...input, actorKey: { kind: "account", issuer: "fake", userId: "bob" } };
    expect(deriveRelayChatActor(forged).key).toEqual(actor.key);
  });

  it("scopes an agent's claimed name to its owner", () => {
    const input = {
      issuer: identity.account.issuer,
      authorUserId: "alice",
      kind: "agent",
      claimedName: "Opus",
      displayName: "Agent",
    } as const;
    const alice = deriveRelayChatActor(input);
    const forger = deriveRelayChatActor({ ...input, authorUserId: "mallory" });
    expect(alice.key).toEqual({
      kind: "agent",
      ownerKey: { kind: "account", ...identity.account },
      claimedName: "Opus",
    });
    expect(alice.assurance).toBe("owner-asserted");
    expect(forger.key).not.toEqual(alice.key);
    expect(forger.key).toMatchObject({ ownerKey: { userId: "mallory" }, claimedName: "Opus" });
    expect(
      deriveRelayChatActor({ ...input, authorUserId: "mallory", claimedName: "Alice's agent" }).key,
    ).toMatchObject({ ownerKey: { userId: "mallory" } });
    expect(deriveRelayChatActor(input).key).toEqual(alice.key);
  });

  it("does not treat a CLI human claim as verified human participation", () => {
    const actor = deriveLocalActor({
      ...local,
      author: { kind: "human" },
      displayName: "Alice",
      origin: "cli",
    });
    expect(actor.origin).toBe("cli");
    expect(actor.assurance).toBe("owner-asserted");
    expect(
      deriveRelayChatActor({
        issuer: identity.account.issuer,
        authorUserId: "alice",
        kind: "human",
        displayName: "Alice",
        origin: "cli",
      }).assurance,
    ).toBe("owner-asserted");
  });

  it("keeps local automation identity workspace-scoped and remote automation owner-scoped", () => {
    const input = {
      ...local,
      author: { kind: "automation", automationId: "collection:tasks#notify" },
      displayName: "Notify",
      origin: "automation",
    } as const;
    const actor = deriveLocalActor(input);
    expect(actor.key).toEqual({
      kind: "automation",
      ownerKey: { kind: "account", ...identity.account },
      workspaceId: "workspace",
      automationId: "collection:tasks#notify",
    });
    expect(deriveLocalActor({ ...input, workspaceId: "copy" }).key).not.toEqual(actor.key);
    const remoteInput = {
      issuer: identity.account.issuer,
      authorUserId: "alice",
      kind: "automation",
      displayName: "Notify",
      automationId: "forged-id",
    } as const;
    const remote = deriveRelayChatActor(remoteInput);
    expect(remote.key).toEqual({
      kind: "remote-automation",
      ownerKey: { kind: "account", ...identity.account },
    });
    expect(JSON.stringify(remote.key)).not.toContain("forged-id");
    expect(remote.assurance).toBe("owner-asserted");
    expect(
      deriveMomentActor(
        {
          kind: "automation",
          automationId: input.author.automationId,
          onBehalfOf: "alice",
          depth: 1,
        },
        { ...local, source: "own-store" },
        "Notify",
      ).key,
    ).toEqual(actor.key);
    const receivedAutomation = deriveMomentActor(
      { kind: "automation", automationId: "forged-id", onBehalfOf: "alice", depth: 1 },
      received,
      "Notify",
    );
    expect(receivedAutomation.key.kind).toBe("remote-automation");
    expect(JSON.stringify(receivedAutomation.key)).not.toContain("forged-id");
    expect(receivedAutomation.assurance).toBe("owner-asserted");
  });
});

it("does not give verified self assurance to a received named author with the recipient's account ID", () => {
  const named = {
    kind: "named",
    userId: identity.account.userId,
    grantId: "grant",
    grantGeneration: 1,
  } as const;
  const actor = deriveMomentActor(named, received, "Alice");
  expect(actor.key).toEqual(
    deriveLocalActor({ ...local, author: { kind: "human" }, displayName: "Alice" }).key,
  );
  expect(actor.assurance).toBe("owner-asserted");
  expect(
    deriveMomentActor(named, { ...received, source: "own-store", ...local }, "Alice").assurance,
  ).toBe("relay-verified");
});

describe("ActorKey storage", () => {
  const moments: readonly MomentAuthor[] = [
    { kind: "unattributed" },
    { kind: "human", humanId: "alice" },
    { kind: "human", humanId: identity.installationId },
    { kind: "agent", agentId: "Opus", onBehalfOf: "alice" },
    { kind: "link", grantId: "grant", principalId: "browser", grantGeneration: 1 },
    { kind: "public", grantId: "grant", principalId: "pseudonym" },
    { kind: "automation", automationId: "collection:tasks#notify", depth: 1 },
  ];

  it("round-trips every variant and restores keys accepted by the typed equality helper", () => {
    const keys = [
      deriveLocalActor({ ...local, author: { kind: "human" }, displayName: "Alice" }).key,
      deriveLocalActor({
        ...local,
        identity: { ...identity, account: null },
        author: { kind: "human" },
        displayName: "Alice",
      }).key,
      deriveLocalActor({
        ...local,
        author: { kind: "agent", claimedName: "Opus" },
        displayName: "Agent",
      }).key,
      deriveLocalActor({
        ...local,
        author: { kind: "automation", automationId: "collection:tasks#notify" },
        displayName: "Notify",
      }).key,
      deriveRelayChatActor({
        issuer: identity.account.issuer,
        authorUserId: "alice",
        kind: "automation",
        displayName: "Notify",
      }).key,
      deriveRelayChatActor({ issuer: null, kind: "human", displayName: "Unknown" }).key,
      ...moments.map((author) => deriveMomentActor(author, { source: "legacy" }, "Old author").key),
      deriveMomentActor(moments[5]!, { ...local, source: "own-store" }, "Notify").key,
    ];
    for (const key of keys) {
      const encoded = serializeActorKey(key);
      const parsed = parseActorKey(encoded);
      expect(parsed).toEqual(key);
      if (parsed === null) throw new Error("Expected a restored ActorKey");
      expect(actorKeysEqual(parsed, key)).toBe(true);
      expect(serializeActorKey(parsed)).toBe(encoded);
    }
  });
});
