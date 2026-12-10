import { describe, expect, it, vi } from "vitest";
import {
  createActorIssuer,
  deriveLocalActor,
  deriveRelayChatActor,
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
  forgetWorkspacePresentation,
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
function local(
  kind: "human" | "agent" | "automation",
  origin: "renderer" | "cli" | "automation" | "unknown" = "renderer",
  account: typeof identity.account | null = identity.account,
) {
  const actor = deriveLocalActor({
    identity: { ...identity, account },
    workspaceId: "w",
    displayName: "Renamed",
    origin,
    author:
      kind === "agent"
        ? { kind, claimedName: "handshake" }
        : kind === "automation"
          ? { kind, automationId: "job" }
          : { kind },
  });
  return message({
    author: { kind, displayName: "Renamed" },
    authorActorKey: serializeActorKey(actor.key),
    ...(origin === "cli" ? { origin } : {}),
  });
}
// Thread "shared" is in a joined shared channel; every other thread is the workspace's own.
function request(
  remote = true,
  workspaceId = "w",
  agentColors: Record<string, "blue" | "rose"> = {},
  shareView?: RegistryEntry["shareView"],
) {
  let workspace: RegistryEntry = {
    workspaceId,
    rootPath: "C:/w",
    kind: "personal",
    mode: "local-first",
    lastOpenedAt: 0,
    sharedChannels: [
      {
        shareId: "s",
        channelWireId: "wire-shared",
        access: "read-write",
        granterEmail: null,
        relayUrl: "https://relay.test",
        recipientUserId: "alice",
        ...(remote ? { serverUrl: issuer } : {}),
      },
    ],
    ...(remote ? { remote: { serverUrl: issuer, ownerUserId: "alice" } } : {}),
    ...(shareView ? { shareView } : {}),
  };
  const store = {
    findThreadChannelId: vi.fn(async ({ threadId }: { threadId: string }) => threadId),
    getChannelWireId: vi.fn(async ({ channelId }: { channelId: string }) => `wire-${channelId}`),
  };
  const assertCurrent = vi.fn();
  const present = createActorPresentationRequest({
    agentColors: () => agentColors,
    readWorkspace: () => workspace,
    store,
    installationId: "device",
    credentials,
    assertCurrent,
  });
  return {
    present,
    store,
    assertCurrent,
    replace: () => {
      workspace = { ...workspace, lastOpenedAt: 1 };
    },
  };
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
    const owner = await r.present(local("human"), "t");
    const app = (displayName: string, written = true) =>
      r.present(
        {
          ...(written ? local("human") : message()),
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
  it("marks a connected agent's post and edit, and no run's post that names itself Claude", async () => {
    const r = request();
    const written = (claimedName: string) =>
      message({
        author: { kind: "agent", displayName: "Claude" },
        authorActorKey: serializeActorKey(
          deriveLocalActor({
            identity,
            workspaceId: "w",
            displayName: "Claude",
            origin: "cli",
            author: { kind: "agent", claimedName },
          }).key,
        ),
      });
    for (const post of [
      message({ author: { kind: "agent", displayName: "Claude" } }),
      written("dohc-mcp"),
    ]) {
      expect(await r.present(post, "t")).toMatchObject({ connected: true });
    }
    for (const post of [
      message({ author: { kind: "agent", displayName: "Claude" }, authorAgentId: "claude" }),
      written("claude"),
      message({ author: { kind: "human", displayName: "Claude" } }),
    ]) {
      expect(await r.present(post, "t")).not.toHaveProperty("connected");
    }
    const [edit, runEdit] = createHistoryPresentationRequest({
      source: "received",
      workspaceId: "w",
      assertCurrent: () => undefined,
    })([
      { kind: "agent", agentId: "dohc-mcp", agentName: "Claude", onBehalfOf: "alice" },
      { kind: "agent", agentId: "claude", onBehalfOf: "alice" },
    ]);
    expect(edit).toMatchObject({ connected: true });
    expect(runEdit).not.toHaveProperty("connected");
  });
  it("scopes groups to a workspace and releases them on close", async () => {
    const first = request(true, "group-first");
    const second = request(true, "group-second");
    const a = await first.present(message(), "t");
    const b = await second.present(message(), "t");
    expect(a.group).not.toBe(b.group);
    forgetWorkspacePresentation("group-first");
    expect((await request(true, "group-first").present(message(), "t")).group).not.toBe(a.group);
    expect((await second.present(message(), "t")).group).toBe(b.group);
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

it.each(["human", "agent"] as const)(
  "Links and Chat share %s keys and presentation across origins",
  async (kind) => {
    const claim = kind === "agent" ? { kind, claimedName: "teammate-agent" } : { kind };
    const input = { issuer, authorUserId: "sam", displayName: "teammate-agent", ...claim };
    const key = serializeActorKey(deriveRelayChatActor(input).key);
    for (const origin of ["renderer", "cli", "automation", "unknown"] as const) {
      expect(serializeActorKey(deriveRelayChatActor({ ...input, origin }).key)).toBe(key);
      expect(serializeActorKey(deriveRelayChatActor({ ...input, issuer: null, origin }).key)).toBe(
        serializeActorKey(deriveRelayChatActor({ ...input, issuer: null }).key),
      );
    }
    const cli = message({
      author: { kind, displayName: input.displayName },
      authorUserId: input.authorUserId,
      origin: "cli",
    });
    const link = chatLinkMessageForPresentation({
      authorKind: kind,
      authorDisplayName: input.displayName,
      authorUserId: input.authorUserId,
    });
    expect(chatActorForPresentation(link, issuer).key).toEqual(
      chatActorForPresentation(cli, issuer).key,
    );
    const present = request(true, "links-origin-" + kind).present;
    expect(await present(link, "t")).toEqual(await present(cli, "t"));
  },
);
