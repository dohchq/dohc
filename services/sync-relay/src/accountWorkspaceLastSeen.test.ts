import { afterEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  LAST_SEEN_FUTURE_SKEW_MS,
  LAST_SEEN_MAX_BODY_BYTES,
} from "@dohc/workspace-contracts/last-seen";
import { ACCOUNT_WORKSPACE_MAX_BODY_BYTES } from "./accountWorkspaceRoutes";
import { maxRequestBodyBytes } from "./relayRoutes";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorages,
  denialBytes,
  json,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "desktop",
  } satisfies AccountSession;
};

const account = (userId: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer session:${userId}:desktop`);
  return { ...init, headers };
};

const getLastSeen = (workspaceId: string, init: RequestInit) =>
  new Request(
    `http://relay.test/sync/account/workspaces/${encodeURIComponent(workspaceId)}/last-seen`,
    { ...init, method: "GET" },
  );

const putLastSeen = (workspaceId: string, init: RequestInit, body: unknown) =>
  new Request(
    `http://relay.test/sync/account/workspaces/${encodeURIComponent(workspaceId)}/last-seen`,
    {
      ...init,
      method: "PUT",
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        "content-type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  );

async function setup(options: { nowMs?: () => number; limiter?: TokenBucketLimiter } = {}) {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, {
    resolvePhoneCapableAccountSession: resolveAccountSession,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.limiter ? { accountOperationRateLimiter: options.limiter } : {}),
  });
  await claimWorkspace(h, "ana", "trip");
  await claimWorkspace(h, "ben", "budget");
  expect(
    storage.inviteWorkspaceMember({
      workspaceId: "trip",
      actorUserId: "ana",
      workspaceName: "Lisbon",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "member-ben",
      newGrantId: () => "grant-ben",
      newShareId: () => "share-trip",
      nowMs: 1_000,
    }),
  ).toMatchObject({ ok: true });
  return { storage, h };
}

describe("workspace last-seen cursor routes", () => {
  it("gives last-seen paths their own body cap, apart from the 1 KiB account-workspace one", () => {
    const cap = (path: string) => maxRequestBodyBytes(new URL(`http://relay.test${path}`));
    expect(cap("/sync/account/workspaces/trip/last-seen")).toBe(LAST_SEEN_MAX_BODY_BYTES);
    expect(cap("//sync/%61ccount/workspaces/trip/last-seen")).toBe(LAST_SEEN_MAX_BODY_BYTES);
    expect(cap("/sync/account/workspaces/trip")).toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
    expect(cap("/sync/account/workspaces")).toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
    expect(cap("/sync/account/workspaces/trip/last-seen/extra")).not.toBe(LAST_SEEN_MAX_BODY_BYTES);
  });

  it("isolates cursors per user, merges monotonically, and clamps future timestamps", async () => {
    let clock = 10_000;
    const { h } = await setup({ nowMs: () => clock });

    expect(await json(await h(getLastSeen("trip", account("ana"))))).toEqual({
      ok: true,
      workspaceId: "trip",
      cursor: null,
    });
    expect(await json(await h(getLastSeen("trip", account("ben"))))).toEqual({
      ok: true,
      workspaceId: "trip",
      cursor: null,
    });

    const anaFirst = await h(
      putLastSeen("trip", account("ana"), {
        cursor: {
          version: 1,
          workspaceSeenAtMs: 5_000,
          objects: { "file:notes/plan.md": 8_000, "app:apps/tracker": 999_999_999 },
        },
      }),
    );
    expect(anaFirst.status).toBe(200);
    expect(await json(anaFirst)).toEqual({
      ok: true,
      workspaceId: "trip",
      cursor: {
        version: 1,
        workspaceSeenAtMs: 5_000,
        objects: {
          "app:apps/tracker": clock + LAST_SEEN_FUTURE_SKEW_MS,
          "file:notes/plan.md": 8_000,
        },
      },
    });

    // Member ben has his own independent cursor and never sees ana's.
    expect(await json(await h(getLastSeen("trip", account("ben"))))).toEqual({
      ok: true,
      workspaceId: "trip",
      cursor: null,
    });

    const benPut = await h(
      putLastSeen("trip", account("ben"), {
        cursor: {
          version: 1,
          workspaceSeenAtMs: 6_000,
          objects: { "file:shared.md": 7_500 },
        },
      }),
    );
    expect(benPut.status).toBe(200);

    // An older PUT from ana merges monotonically without losing newer timestamps.
    clock = 100_000;
    const anaSecond = await h(
      putLastSeen("trip", account("ana"), {
        cursor: {
          version: 1,
          workspaceSeenAtMs: 9_000,
          objects: { "file:notes/plan.md": 6_000, "file:notes/new.md": 12_000 },
        },
      }),
    );
    expect(anaSecond.status).toBe(200);
    expect(await json(anaSecond)).toEqual({
      ok: true,
      workspaceId: "trip",
      cursor: {
        version: 1,
        workspaceSeenAtMs: 9_000,
        objects: {
          "app:apps/tracker": 10_000 + LAST_SEEN_FUTURE_SKEW_MS,
          "file:notes/new.md": 12_000,
        },
      },
    });
  });

  it("refuses cookies, non-members, fenced accounts, invalid cursors, and rate-limited callers", async () => {
    const limiter = new TokenBucketLimiter(10, 0.001, 100);
    const { storage, h } = await setup({ limiter });

    const nonMember = await denialBytes(await h(getLastSeen("budget", account("ana"))));
    const unknown = await denialBytes(await h(getLastSeen("no-such-workspace", account("ana"))));
    expect(nonMember).toBe(unknown);

    const cookieHeaders = new Headers(account("ana").headers);
    cookieHeaders.set("cookie", "dohc_session=secret");
    expect((await h(getLastSeen("trip", { headers: cookieHeaders }))).status).toBe(404);

    const badBody = await h(
      putLastSeen("trip", account("ana"), {
        cursor: {
          version: 1,
          workspaceSeenAtMs: 1_000,
          objects: { "invalid:key": 2_000 },
        },
      }),
    );
    expect(badBody.status).toBe(400);

    const extraField = await h(
      putLastSeen("trip", account("ana"), {
        cursor: { version: 1, workspaceSeenAtMs: 1_000, objects: {} },
        userId: "ben",
      }),
    );
    expect(extraField.status).toBe(400);

    initializeAccountDeletion(storage, "test-key");
    fenceAccount(storage, "test-key", "ben", "ben@dohc.test");
    expect((await h(getLastSeen("trip", account("ben")))).status).toBe(404);

    // Exhaust rate limiter for ana's session.
    let status = 200;
    for (let i = 0; i < 15; i += 1) {
      status = (await h(getLastSeen("trip", account("ana")))).status;
      if (status === 503) break;
    }
    expect(status).toBe(503);
  });

  it("deletes a member's last-seen row when removed, on leave, and on account deletion", async () => {
    const { storage, h } = await setup();
    const rowsFor = (userId: string) =>
      storage.db
        .prepare("SELECT workspace_id FROM sync_relay_workspace_last_seen WHERE user_id = ?")
        .all(userId)
        .map((row) => String(row.workspace_id));

    expect(
      (
        await h(
          putLastSeen("trip", account("ana"), {
            cursor: { version: 1, workspaceSeenAtMs: 5_000, objects: { "file:a.md": 6_000 } },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h(
          putLastSeen("trip", account("ben"), {
            cursor: { version: 1, workspaceSeenAtMs: 5_000, objects: { "file:b.md": 6_000 } },
          }),
        )
      ).status,
    ).toBe(200);
    expect(rowsFor("ben")).toEqual(["trip"]);

    // Removing member ben deletes ben's row while keeping owner ana's row intact.
    expect(
      storage.removeWorkspaceMember({
        workspaceId: "trip",
        actorUserId: "ana",
        memberId: "member-ben",
        nowMs: 2_000,
      }),
    ).toMatchObject({ ok: true });
    expect(rowsFor("ben")).toEqual([]);
    expect(rowsFor("ana")).toEqual(["trip"]);
    expect((await h(getLastSeen("trip", account("ben")))).status).toBe(404);

    // A member who leaves also loses their stored cursor row.
    expect(
      storage.inviteWorkspaceMember({
        workspaceId: "trip",
        actorUserId: "ana",
        workspaceName: "Lisbon",
        email: "cat@dohc.test",
        recipientUserId: "cat",
        newMemberId: () => "member-cat",
        newGrantId: () => "grant-cat",
        newShareId: () => "share-trip",
        nowMs: 3_000,
      }),
    ).toMatchObject({ ok: true });
    expect(
      (
        await h(
          putLastSeen("trip", account("cat"), {
            cursor: { version: 1, workspaceSeenAtMs: 5_000, objects: { "file:c.md": 6_000 } },
          }),
        )
      ).status,
    ).toBe(200);
    expect(rowsFor("cat")).toEqual(["trip"]);
    expect(
      storage.leaveWorkspace({ workspaceId: "trip", userId: "cat", nowMs: 4_000 }),
    ).toMatchObject({ ok: true });
    expect(rowsFor("cat")).toEqual([]);
    expect(rowsFor("ana")).toEqual(["trip"]);

    // Account deletion purges ana's rows too.
    initializeAccountDeletion(storage, "deletion-test");
    purgeAccountRows(storage, "ana", "ana@dohc.test", {
      workspaces: [{ workspaceId: "trip", replicationEpoch: null, streamIdentity: null }],
      shareIds: [],
      datasets: [],
      grantIds: [],
      publicationIds: [],
    });
    expect(rowsFor("ana")).toEqual([]);
  });
});
