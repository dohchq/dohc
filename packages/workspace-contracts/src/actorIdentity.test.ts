import { describe, expect, it } from "vitest";
import type { MomentAuthor } from "./engine";
import {
  actorHueInput,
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
  it("keeps signed-out installation and signed-in account keys separate", () => {
    const offline = deriveLocalActor({
      ...local,
      identity: { ...identity, account: null },
      author: { kind: "human" },
      displayName: "Alice",
      origin: "renderer",
    });
    const online = deriveLocalActor({
      ...local,
      author: { kind: "human" },
      displayName: "Alice",
      origin: "renderer",
    });
    expect(offline).toEqual({
      key: { kind: "installation", installationId: "local:installation" },
      displayName: "Alice",
      origin: "renderer",
      assurance: "local",
    });
    expect(online.key).toEqual({ kind: "account", ...identity.account });
    expect(online.assurance).toBe("local");
    expect(online.key).not.toEqual(offline.key);
    // A local write need not have a relay author or an enrolled workspace.
    expect(
      deriveLocalActor({
        ...local,
        workspaceId: "unsynced",
        author: { kind: "human" },
        displayName: "Alice",
      }).key,
    ).toEqual(online.key);
  });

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

  it("keeps a live link's public identity without inventing a grant or internal participant", () => {
    const actor = deriveMomentActor(
      { kind: "link", publicPrincipalId: "public-ana", label: "Ana" },
      received,
      "Ana",
    );
    expect(actor.key).toEqual({ kind: "link", publicPrincipalId: "public-ana" });
    expect(parseActorKey(serializeActorKey(actor.key))).toEqual(actor.key);
    expect(actor.assurance).toBe("owner-asserted");
    const other = deriveMomentActor(
      { kind: "link", publicPrincipalId: "public-bea", label: "Ana" },
      received,
      "Ana",
    );
    expect(actorKeysEqual(actor.key, other.key)).toBe(false);
    expect(actorHueInput(actor.key)).not.toEqual(actorHueInput(other.key));
  });
});

it("does not rate an omitted local admission origin as local", () => {
  const input = {
    identity,
    workspaceId: "workspace",
    author: { kind: "human" },
    displayName: "Alice",
  } as const;
  // Deliberately exercise an untyped caller that omitted the required origin.
  // @ts-expect-error Local admission must provide an origin.
  expect(deriveLocalActor(input).assurance).not.toBe("local");
});

it.each([
  { kind: "named", userId: "alice", grantId: "grant", grantGeneration: 1 },
  { kind: "link", grantId: "grant", principalId: "browser", grantGeneration: 1 },
] as const)("does not verify a received $kind History claim", (author) => {
  expect(
    deriveMomentActor(author, { source: "received", relayIssuer: identity.account.issuer }, "Alice")
      .assurance,
  ).toBe("owner-asserted");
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

it("normalizes issuer scheme, host, trailing slashes and default ports in every derivation", () => {
  const plain = createActorIssuer("https://s.example");
  for (const raw of ["https://s.example/", "HTTPS://S.EXAMPLE:443/", "https://s.example///"]) {
    const issuer = createActorIssuer(raw);
    expect(issuer).toBe(plain);
    const actor = deriveLocalActor({
      ...local,
      identity: { ...identity, account: { issuer, userId: "alice" } },
      author: { kind: "human" },
      displayName: "Alice",
    });
    expect(actor.key).toEqual(
      deriveRelayChatActor({
        issuer: plain,
        authorUserId: "alice",
        kind: "human",
        displayName: "Alice",
      }).key,
    );
    expect(actor.key).toEqual(
      deriveMomentActor(
        { kind: "named", userId: "alice", grantId: "grant", grantGeneration: 1 },
        { source: "received", relayIssuer: issuer },
        "Alice",
      ).key,
    );
  }
  expect(createActorIssuer("HTTP://S.EXAMPLE:80/base/")).toBe("http://s.example/base");
  expect(createActorIssuer("https://S.EXAMPLE:8443/CaseSensitive/")).toBe(
    "https://s.example:8443/CaseSensitive",
  );
  expect(() => createActorIssuer("not a server URL")).toThrow();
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

  it("rejects malformed serialized keys", () => {
    for (const serialized of [
      "corrupt",
      "null",
      "[]",
      "{}",
      '{"kind":"unknown","userId":"alice"}',
      '{"kind":"account","issuer":"https://s.example"}',
      '{"kind":"account","issuer":"bad URL","userId":"alice"}',
      '{"kind":"account","issuer":"https://s.example","userId":""}',
      '{"kind":"installation","installationId":12}',
      '{"kind":"legacy-human","identityKind":"account","humanId":"local:installation"}',
      '{"kind":"agent","ownerKey":{"kind":"unknown"},"claimedName":"Opus"}',
      '{"kind":"agent","ownerKey":{"kind":"installation","installationId":"local:installation"},"claimedName":""}',
      '{"kind":"automation","ownerKey":null,"workspaceId":"","automationId":"rule"}',
      '{"kind":"remote-automation","ownerKey":null}',
      '{"kind":"link","grantId":"grant"}',
      '{"kind":"public","grantId":"grant","principalId":false}',
      '{"kind":"account","issuer":"https://s.example","userId":"alice","assurance":"local"}',
    ]) {
      expect(parseActorKey(serialized)).toBeNull();
    }
  });
});
