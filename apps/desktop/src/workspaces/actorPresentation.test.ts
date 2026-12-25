import { describe, expect, it, vi } from "vitest";
import {
  createActorIssuer,
  deriveLocalActor,
  serializeActorKey,
} from "@dohc/workspace-contracts/actor-identity";
import { ACTOR_HUES, actorHueSlot } from "@dohc/workspace-contracts/actor-presentation";
import type { ChatMessage, MomentAuthor } from "@dohc/workspace-contracts/engine";
import type { RegistryEntry } from "./registryStore";
import type { CloudCredentials } from "./cloudCredentialStore";
import {
  chatLinkMessageForPresentation,
  chatActorForPresentation,
  createActorPresentationRequest,
  createHistoryPresentationRequest,
} from "./actorPresentation";

vi.mock("@dohc/workspace-contracts/actor-identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/workspace-contracts/actor-identity")>();
  return { ...actual, createActorIssuer: vi.fn(actual.createActorIssuer) };
});

const issuer = createActorIssuer("https://account.test");
const credentials: CloudCredentials = {
  serverUrl: issuer,
  email: "alice@example.test",
  userId: "alice",
  token: "token",
  relayUrl: "https://relay.test",
};
const identity = { installationId: "device", account: { issuer, userId: "alice" } };
const message = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  workspaceId: "w",
  id: "m",
  threadId: "t",
  author: { kind: "human", displayName: "Renamed" },
  authorUserId: "alice",
  body: "Hi",
  createdAtMs: 0,
  attachments: [],
  ...overrides,
});
function local() {
  const actor = deriveLocalActor({
    identity,
    workspaceId: "w",
    displayName: "Renamed",
    origin: "renderer",
    author: { kind: "human" },
  });
  return message({ authorActorKey: serializeActorKey(actor.key) });
}
function request() {
  const workspace: RegistryEntry = {
    workspaceId: "w",
    rootPath: "C:/w",
    kind: "personal",
    mode: "local-first",
    lastOpenedAt: 0,
    remote: { serverUrl: issuer, ownerUserId: "alice" },
  };
  const present = createActorPresentationRequest({
    agentColors: () => ({}),
    readWorkspace: () => workspace,
    store: {
      findThreadChannelId: async ({ threadId }) => threadId,
      getChannelWireId: async ({ channelId }) => `wire-${channelId}`,
    },
    installationId: "device",
    credentials,
    assertCurrent: () => undefined,
  });
  return { present };
}
describe("chat presentation admission", () => {
  it("keeps a connected agent that uses your agent's name out of that agent's group on another device", async () => {
    const r = request();
    const written = (claimedName: string) =>
      message({
        author: { kind: "agent", displayName: "Nova" },
        authorActorKey: serializeActorKey(
          deriveLocalActor({
            identity,
            workspaceId: "w",
            displayName: "Nova",
            origin: "cli",
            author: { kind: "agent", claimedName },
          }).key,
        ),
      });
    const yours = message({
      author: { kind: "agent", displayName: "Nova" },
      authorAgentId: "default",
    });
    const connected = message({ author: { kind: "agent", displayName: "Nova" } });
    const group = async (row: Parameters<typeof r.present>[0]) => (await r.present(row, "t")).group;
    expect(await group(connected)).not.toBe(await group(yours));
    expect(await group(yours)).toBe(await group(written("default")));
    expect(await group(connected)).toBe(await group(written("dohc-mcp")));
  });
  it("shows an app's message as the app's, apart from its owner and from other apps", async () => {
    const r = request();
    const owner = await r.present(local(), "t");
    const app = (displayName: string, written = true) =>
      r.present(
        {
          ...(written ? local() : message()),
          author: { kind: "human", displayName },
          origin: "app",
        },
        "t",
      );
    const island = await app("workshop-island");
    expect(owner.self).toBe(true);
    expect(island).toMatchObject({ self: false, hue: null });
    expect(island.group).not.toBe(owner.group);
    // The same app's message from another of the owner's devices joins it.
    expect((await app("workshop-island", false)).group).toBe(island.group);
    expect((await app("garden")).group).not.toBe(island.group);
  });
  it("tells link holders apart by their link principal, never by an account, and never as you", async () => {
    const r = request();
    const link = (principalId: string, displayName = "Guest"): ChatMessage =>
      message({
        author: { kind: "link", displayName, grantId: "grant-1", principalId },
        authorUserId: undefined,
      });
    expect(chatActorForPresentation(link("p1"), issuer)).toMatchObject({
      key: { kind: "link", grantId: "grant-1", principalId: "p1" },
      assurance: "relay-verified",
    });
    const first = await r.present(link("p1"), "t");
    expect(first).toMatchObject({ hue: null, self: false });
    expect(first.group.startsWith("unknown:")).toBe(false);
    expect((await r.present(link("p1", "Renamed"), "other")).group).toBe(first.group);
    expect((await r.present(link("p2"), "t")).group).not.toBe(first.group);
    expect(await r.present(link("p3", "alice"), "t")).toMatchObject({ self: false });
    expect((await r.present(message(), "t")).group).not.toBe(first.group);
    const entry = {
      authorKind: "link" as const,
      authorDisplayName: "Guest",
      linkGrantId: "grant-1",
      linkPrincipalId: "p1",
    };
    expect((await r.present(chatLinkMessageForPresentation(entry), "t")).group).toBe(first.group);
  });
});

describe("History presentation", () => {
  const history = (serverUrl: string | undefined = issuer) =>
    createHistoryPresentationRequest({
      source: "own-store",
      workspaceId: "w",
      assertCurrent: () => undefined,
      serverUrl,
      synced: serverUrl !== undefined,
      installationId: "device",
      credentials,
    });
  const received = () =>
    createHistoryPresentationRequest({
      source: "received",
      workspaceId: "w",
      assertCurrent: () => undefined,
    });
  const named = (userId: string): MomentAuthor => ({
    kind: "named",
    userId,
    grantId: "grant",
    grantGeneration: 1,
  });
  const agent = (agentId: string, onBehalfOf = "alice"): MomentAuthor => ({
    kind: "agent",
    agentId,
    onBehalfOf,
  });

  it("does not take a person on the workspace's server for you because your account elsewhere has their user id", () => {
    const [person, agentOf, installation, sam] = history("https://other.test")([
      { kind: "human", humanId: "alice" },
      agent("handshake"),
      { kind: "human", humanId: "device" },
      named("alice"),
    ]);
    expect(person).toMatchObject({ hue: "rose", self: false });
    expect(agentOf).toMatchObject({ hue: null, self: false });
    expect(installation!.self).toBe(true);
    expect(sam).toMatchObject({ hue: "rose", self: false });
    expect(history("https://account.test/")([{ kind: "human", humanId: "alice" }])[0]!.self).toBe(
      true,
    );
  });

  it("never resolves an issuer or self for received History", () => {
    vi.mocked(createActorIssuer).mockClear();
    const tokens = received()([
      named("alice"),
      { kind: "human", humanId: "alice" },
      { kind: "human", humanId: "device" },
      { kind: "human", humanId: "local:device" },
      agent("handshake"),
    ]);
    expect(createActorIssuer).not.toHaveBeenCalled();
    expect(tokens.map((token) => token.self)).toEqual([false, false, false, false, false]);
    expect(tokens.map((token) => token.hue)).toEqual([
      null,
      "rose",
      ACTOR_HUES[actorHueSlot("device")],
      null,
      null,
    ]);
    expect(tokens[0]!.group).toMatch(/^unknown:/);
    expect(tokens[3]!.group).toMatch(/^unknown:/);
  });
});
