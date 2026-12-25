import { UnauthorizedError, type ResolveActor } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNamedLiveBrowserSessions } from "./namedLiveBrowserSessions";
import type { SyncRelayShareGrantRow, SyncRelayShareRow } from "./storage";

const alice = {
  kind: "named" as const,
  userId: "alice",
  workspaceId: "workspace",
  shareId: "share-alice",
  grantId: "grant-alice",
};
const bob = {
  kind: "named" as const,
  userId: "bob",
  workspaceId: "workspace",
  shareId: "share-bob",
  grantId: "grant-bob",
};

function fixture(
  overrides: {
    retentionMs?: number;
    idleMs?: number;
  } = {},
) {
  let time = 100;
  const shares = new Map<string, SyncRelayShareRow>();
  const grants = new Map<string, SyncRelayShareGrantRow>();
  for (const context of [alice, bob]) {
    shares.set(context.shareId, {
      shareId: context.shareId,
      workspaceId: context.workspaceId,
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
      createdAtMs: 1,
    });
    grants.set(context.grantId, {
      grantId: context.grantId,
      shareId: context.shareId,
      principalKind: "user",
      principalUserId: context.userId,
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    });
  }
  const storage = {
    getShare: (id: string) => shares.get(id) ?? null,
    getShareGrant: vi.fn((id: string) => grants.get(id) ?? null),
    workspaces: { isOwnedBy: () => true },
    findChannelCreateKind: () => null,
    canvasListFolders: () => [],
  };
  const resolveActor = vi.fn<ResolveActor>(async (request, workspaceId) => {
    const cookie = request.headers.get("cookie");
    const userId = cookie === "session=alice" ? "alice" : cookie === "session=bob" ? "bob" : null;
    if (!userId) throw new UnauthorizedError();
    return { userId, workspaceId };
  });
  const options = {
    storage,
    resolveActor,
    maxSessions: 3,
    retentionMs: 1000,
    maxSessionsPerAccount: 16,
    now: () => time,
    elapsedNow: () => time,
    ...overrides,
  };
  return {
    sessions: createNamedLiveBrowserSessions(options),
    resolveActor,
    grants,
    setTime(value: number) {
      time = value;
    },
  };
}

function request(user = "alice") {
  return new Request("https://share.example.test/api/live?session=ignored", {
    method: "POST",
    headers: {
      cookie: `session=${user}`,
      authorization: "Bearer bob",
      "x-user-id": "bob",
      "content-type": "application/json",
    },
    body: JSON.stringify({ userId: "bob", grantId: bob.grantId, workspaceId: "forged" }),
  });
}

afterEach(() => vi.resetAllMocks());

describe("private named browser route sessions", () => {
  it("issues distinct opaque mappings and resolves only the recorded account through its cookie", async () => {
    const state = fixture();
    const first = state.sessions.create(alice)!;
    const second = state.sessions.create(bob)!;
    const third = state.sessions.create(alice)!;
    expect(first).toEqual({
      discriminator: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/u),
      expiresAtMs: 1100,
    });
    expect(new Set([first.discriminator, second.discriminator, third.discriminator]).size).toBe(3);
    const incoming = request();
    expect(await state.sessions.resolve(incoming, first.discriminator)).toEqual(alice);
    expect(incoming.bodyUsed).toBe(false);
    const authenticated = state.resolveActor.mock.calls[0]![0];
    expect([...authenticated.headers]).toEqual([["cookie", "session=alice"]]);
    expect(await state.sessions.resolve(request("bob"), first.discriminator)).toBeNull();
    expect(await state.sessions.resolve(request(), second.discriminator)).toBeNull();
    expect(await state.sessions.resolve(request("bob"), second.discriminator)).toEqual(bob);
    expect(await state.sessions.resolve(request(), third.discriminator)).toEqual(alice);
    expect(await state.sessions.resolve(request(), first.discriminator)).toEqual(alice);
  });

  it("invalidates the old grant generation during authentication without disturbing other mappings", async () => {
    const state = fixture();
    const old = state.sessions.create(alice)!;
    const other = state.sessions.create(bob)!;
    const advanceGeneration = () => {
      state.grants.get(alice.grantId)!.generation += 1;
    };
    state.resolveActor.mockImplementationOnce(async (_request, workspaceId) => {
      advanceGeneration();
      return { userId: "alice", workspaceId };
    });
    expect(await state.sessions.resolve(request("alice"), old.discriminator)).toBeNull();
    expect(state.sessions.remove(old.discriminator)).toBe(false);
    expect(await state.sessions.resolve(request("bob"), other.discriminator)).toEqual(bob);
    const fresh = state.sessions.create(alice)!;
    expect(await state.sessions.resolve(request(), fresh.discriminator)).toEqual(alice);
    expect(await state.sessions.resolve(request(), old.discriminator)).toBeNull();
  });
});

describe("a session nobody uses", () => {
  const hour = 60 * 60 * 1000;
  const policy = { retentionMs: 12 * hour, idleMs: 15 * 60 * 1000 };

  it("is removed once its first window passes without a use", async () => {
    const state = fixture(policy);
    const { discriminator } = state.sessions.create(alice)!;
    state.setTime(100 + policy.idleMs - 1);
    expect(await state.sessions.resolve(request(), discriminator)).toEqual(alice);
    state.setTime(100 + policy.idleMs - 1 + policy.idleMs);
    expect(await state.sessions.resolve(request(), discriminator)).toBeNull();
    expect(state.sessions.remove(discriminator)).toBe(false);
  });
});
