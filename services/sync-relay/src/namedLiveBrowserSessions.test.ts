import { randomBytes } from "node:crypto";
import { UnauthorizedError, type ResolveActor } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNamedLiveBrowserSessions } from "./namedLiveBrowserSessions";
import type { SyncRelayShareGrantRow, SyncRelayShareRow } from "./storage";

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return { ...original, randomBytes: vi.fn(original.randomBytes) };
});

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
    maxSessions?: number;
    retentionMs?: number;
    idleMs?: number;
    now?: () => number;
  } = {},
) {
  let time = 100,
    elapsed: number | undefined;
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
    elapsedNow: () => elapsed ?? time,
    ...overrides,
  };
  return {
    sessions: createNamedLiveBrowserSessions(options),
    options,
    storage,
    resolveActor,
    grants,
    shares,
    setTime(value: number) {
      time = value;
    },
    /** Lets elapsed time part from the wall clock, which otherwise stands for both. */
    setElapsed(value: number) {
      elapsed = value;
    },
  };
}

function request(user = "alice", signal?: AbortSignal) {
  return new Request("https://share.example.test/api/live?session=ignored", {
    method: "POST",
    signal,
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

  it("refuses a newly authorized different account even when the exact grant now names that account", async () => {
    const state = fixture();
    const issued = state.sessions.create(alice)!;
    state.grants.get(alice.grantId)!.principalUserId = "bob";
    expect(await state.sessions.resolve(request("bob"), issued.discriminator)).toBeNull();
  });

  it.each([
    ["before", "alice"],
    ["during", "alice"],
    ["before", "nobody"],
    ["during", "nobody"],
  ])(
    "invalidates the old grant generation %s authentication by %s without disturbing other mappings",
    async (timing, caller) => {
      const state = fixture();
      const old = state.sessions.create(alice)!;
      const other = state.sessions.create(bob)!;
      const advanceGeneration = () => {
        state.grants.get(alice.grantId)!.generation += 1;
      };
      if (timing === "before") advanceGeneration();
      else
        state.resolveActor.mockImplementationOnce(async (_request, workspaceId) => {
          advanceGeneration();
          if (caller === "nobody") throw new UnauthorizedError();
          return { userId: "alice", workspaceId };
        });
      expect(await state.sessions.resolve(request(caller), old.discriminator)).toBeNull();
      expect(state.sessions.remove(old.discriminator)).toBe(false);
      expect(await state.sessions.resolve(request("bob"), other.discriminator)).toEqual(bob);
      const fresh = state.sessions.create(alice)!;
      expect(await state.sessions.resolve(request(), fresh.discriminator)).toEqual(alice);
      expect(await state.sessions.resolve(request(), old.discriminator)).toBeNull();
    },
  );

  it("rejects invalid or inconsistent stored grant snapshots at creation", () => {
    for (const generation of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const state = fixture();
      state.grants.get(alice.grantId)!.generation = generation;
      expect(() => state.sessions.create(alice)).toThrow("Invalid named session grant");
    }
    for (const change of [
      (state: ReturnType<typeof fixture>) => state.grants.delete(alice.grantId),
      (state: ReturnType<typeof fixture>) => {
        state.grants.get(alice.grantId)!.grantId = "other";
      },
      (state: ReturnType<typeof fixture>) => {
        state.grants.get(alice.grantId)!.principalUserId = "bob";
      },
      (state: ReturnType<typeof fixture>) => {
        state.grants.get(alice.grantId)!.shareId = bob.shareId;
      },
      (state: ReturnType<typeof fixture>) => {
        state.grants.get(alice.grantId)!.access = "comment";
      },
      (state: ReturnType<typeof fixture>) => {
        state.grants.get(alice.grantId)!.status = "revoked";
      },
      (state: ReturnType<typeof fixture>) => {
        state.shares.get(alice.shareId)!.workspaceId = "other";
      },
    ]) {
      const state = fixture();
      change(state);
      expect(() => state.sessions.create(alice)).toThrow("Invalid named session grant");
    }
    const state = fixture();
    const failure = new Error("grant storage unavailable");
    state.storage.getShareGrant.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => state.sessions.create(alice)).toThrow(failure);
  });

  it("does not resolve absent, removed, or restarted mappings or disturb another mapping", async () => {
    const state = fixture();
    const first = state.sessions.create(alice)!;
    const second = state.sessions.create(bob)!;
    expect(await state.sessions.resolve(request(), "unknown")).toBeNull();
    expect(state.sessions.remove(first.discriminator)).toBe(true);
    expect(state.sessions.remove(first.discriminator)).toBe(false);
    expect(await state.sessions.resolve(request(), first.discriminator)).toBeNull();
    expect(
      await createNamedLiveBrowserSessions(state.options).resolve(
        request("bob"),
        second.discriminator,
      ),
    ).toBeNull();
    expect(state.resolveActor).not.toHaveBeenCalled();
    expect(await state.sessions.resolve(request("bob"), second.discriminator)).toEqual(bob);
  });

  it.each(["remove", "replace", "expire", "abort"])(
    "refuses when %s occurs during authentication",
    async (action) => {
      const state = fixture({ maxSessions: 17 });
      const issued = state.sessions.create(alice)!;
      const controller = new AbortController();
      state.resolveActor.mockImplementationOnce(async (_request, workspaceId) => {
        if (action === "remove") state.sessions.remove(issued.discriminator);
        if (action === "replace") for (let i = 0; i < 16; i++) state.sessions.create(alice);
        if (action === "expire") state.setTime(issued.expiresAtMs);
        if (action === "abort") controller.abort();
        return { userId: "alice", workspaceId };
      });
      expect(
        await state.sessions.resolve(request("alice", controller.signal), issued.discriminator),
      ).toBeNull();
    },
  );

  it("refuses an in-flight result after removal and replacement at the same discriminator", async () => {
    const state = fixture();
    vi.mocked(randomBytes)
      .mockReturnValueOnce(Buffer.alloc(9) as never)
      .mockReturnValueOnce(Buffer.alloc(9) as never);
    const first = state.sessions.create(alice)!;
    state.resolveActor.mockImplementationOnce(async (_request, workspaceId) => {
      state.sessions.remove(first.discriminator);
      expect(state.sessions.create(bob)!.discriminator).toBe(first.discriminator);
      return { userId: "alice", workspaceId };
    });
    expect(await state.sessions.resolve(request(), first.discriminator)).toBeNull();
    expect(await state.sessions.resolve(request("bob"), first.discriminator)).toEqual(bob);
  });

  it("refuses missing and link sessions without consuming the named mapping", async () => {
    const state = fixture();
    const issued = state.sessions.create(alice)!;
    for (const cookie of [null, "dohc_share_link=secret; dohc_profile=secret"]) {
      const incoming = request();
      if (cookie === null) incoming.headers.delete("cookie");
      else incoming.headers.set("cookie", cookie);
      expect(await state.sessions.resolve(incoming, issued.discriminator)).toBeNull();
    }
    expect(await state.sessions.resolve(request(), issued.discriminator)).toEqual(alice);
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
