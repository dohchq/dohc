import { afterEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  NOTICE_DISMISSED_RETENTION_MS,
  NOTICE_READ_RETENTION_MS,
  NOTICE_UNREAD_RETENTION_MS,
  type PostNoticeRequest,
  type RelayNotice,
  type RelayNoticePage,
} from "@dohc/workspace-contracts/relay";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { noticeReachReads } from "./storage/notices";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  countRows,
  inspectDatabase,
  json,
  jsonBody,
  reopenTestStorage,
  request,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  storagePath,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

afterEach(closeTestStorages);

const WORKSPACE = "workspace-trip";

let clock = 10_000;
let current: SyncRelayStorage;
let shares = 0;

// A named share made in storage. A named share also sends its person a
// notice that it arrived (shareNotices.test.ts); these tests settle that
// delivery at once, so each sees only the notices it posts.
function grant(input: { paths: string[]; recipientUserId: string; versionId?: string }): string {
  const shareId = `share-${shares}`;
  const grantId = `grant-${shares}`;
  shares += 1;
  current.createShare({
    share: {
      shareId,
      workspaceId: WORKSPACE,
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: input.paths, versionId: input.versionId ?? null }),
      createdAtMs: clock,
    },
    grant: {
      grantId,
      shareId,
      principalKind: "user",
      principalUserId: input.recipientUserId,
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: clock,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const db = inspectDatabase(storagePath(current));
  db.prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?").run(grantId);
  db.close();
  return shareId;
}

async function relay(
  overrides: HandlerOverrides = {},
): Promise<{ h: SyncRelayHandler; storage: SyncRelayStorage }> {
  clock = 10_000;
  shares = 0;
  const storage = await testStorage();
  // These tests fill lists with 1,000 rows, one commit each. None tests crash
  // durability, so skip the per-commit disk flush.
  (storage as unknown as StorageContext).db.exec("PRAGMA synchronous = OFF");
  current = storage;
  const h = testHandler(storage, {
    nowMs: () => clock,
    lookupUserDisplayName: (userId) => `Name ${userId}`,
    ...overrides,
  });
  await claimWorkspace(h, "owner", WORKSPACE);
  return { h, storage };
}

async function sharedTrip(overrides: HandlerOverrides = {}) {
  const setup = await relay(overrides);
  const shareId = grant({ paths: ["trip"], recipientUserId: "ana" });
  return { ...setup, shareId };
}

function notice(overrides: Partial<PostNoticeRequest> = {}): PostNoticeRequest {
  return {
    noticeId: "automation-failed:run-1",
    recipientUserId: "owner",
    workspaceId: WORKSPACE,
    kind: "automation-failed",
    title: "Stamp the finish date failed",
    body: "Finished on is not a date field.",
    target: { path: "trip/tasks", automation: "finished-date" },
    originInstallId: "install-a",
    ...overrides,
  } as PostNoticeRequest;
}

async function post(
  h: SyncRelayHandler,
  sender: string,
  body: PostNoticeRequest,
): Promise<Response> {
  return h(request(sender, "/sync/notices", jsonBody(body)));
}

async function pull(
  h: SyncRelayHandler,
  userId: string,
  cursor?: string,
  limit?: number,
): Promise<RelayNoticePage> {
  const query = new URLSearchParams({
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit: String(limit) }),
  });
  const response = await h(request(userId, `/sync/notices?${query}`));
  expect(response.status, await response.clone().text()).toBe(200);
  const { ok, ...page } = (await response.json()) as RelayNoticePage & { ok: true };
  expect(ok).toBe(true);
  return page;
}

async function pullAll(h: SyncRelayHandler, userId: string): Promise<RelayNotice[]> {
  const rows: RelayNotice[] = [];
  for (let cursor: string | undefined, more = true; more;) {
    const page = await pull(h, userId, cursor, 200);
    rows.push(...page.notices);
    cursor = page.nextCursor;
    more = page.hasMore;
  }
  return rows;
}

async function mark(
  h: SyncRelayHandler,
  userId: string,
  marks: { noticeId: string; mark: "read" | "dismissed" }[],
): Promise<void> {
  const response = await h(request(userId, "/sync/notices/marks", jsonBody({ marks })));
  expect(response.status, await response.clone().text()).toBe(200);
}

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(await json(response)).toMatchObject({ ok: false, code: "notice_refused" });
}

async function expectRateLimited(response: Response): Promise<void> {
  expect(response.status).toBe(429);
  expect(await json(response)).toMatchObject({ ok: false, code: "notice_rate_limited" });
}

describe("notice list", () => {
  it("posts to your own list and serves it to your other computers", async () => {
    const { h } = await relay();
    const own = notice({
      kind: "agent-run",
      noticeId: "agent-run:1",
      title: "Your agent finished",
      target: {},
    });

    const posted = await post(h, "owner", own);
    expect(posted.status, await posted.clone().text()).toBe(200);

    expect(await pull(h, "owner")).toEqual({
      notices: [
        {
          noticeId: "agent-run:1",
          changeSeq: 1,
          workspaceId: WORKSPACE,
          recipientShareId: null,
          kind: "agent-run",
          senderKind: "agent",
          senderUserId: "owner",
          senderLabel: "Name owner",
          title: "Your agent finished",
          body: own.body,
          target: {},
          originInstallId: "install-a",
          createdAtMs: 10_000,
          readAtMs: null,
          dismissedAtMs: null,
          expiresAtMs: 10_000 + NOTICE_UNREAD_RETENTION_MS,
          removed: false,
        },
      ],
      nextCursor: "1",
      hasMore: false,
      replace: true,
      personalAgentsRevision: 0,
    });
    expect((await pull(h, "someone-else")).notices).toEqual([]);
  });

  it("refuses a notice to yourself through a share you do not hold", async () => {
    const { h, storage, shareId } = await sharedTrip();
    const benShare = grant({ paths: ["budget"], recipientUserId: "ben" });
    const toSelf = (share: string, noticeId: string) =>
      notice({
        kind: "agent-run",
        recipientUserId: "ana",
        workspaceId: undefined,
        shareId: share,
        noticeId,
      });

    await expectRefused(await post(h, "ana", toSelf(benShare, "probe")));
    await expectRefused(await post(h, "ana", toSelf("share-none", "missing")));
    expect((await post(h, "ana", toSelf(shareId, "own"))).status).toBe(200);
    seedLinkGrant(storage, { grantId: "link-1", shareId: benShare, secretHash: sha256("secret") });
    seedDependentGrant(storage, {
      shareId: benShare,
      parentGrantId: "link-1",
      grantId: "from-link-lee",
      principalUserId: "lee",
      createdAtMs: clock,
    });
    expect(
      (
        await post(
          h,
          "lee",
          notice({
            kind: "agent-run",
            recipientUserId: "lee",
            workspaceId: undefined,
            shareId: benShare,
          }),
        )
      ).status,
    ).toBe(200);

    expect(storage.revokeShare(shareId, clock)).toBe(true);
    await expectRefused(await post(h, "ana", toSelf(shareId, "after")));
    expect((await pull(h, "ana")).notices.map((row) => row.noticeId)).toEqual(["own"]);
  });

  it("requires a bearer credential and refuses browser cookies", async () => {
    const { h } = await relay();
    expect((await h(request(null, "/sync/notices"))).status).toBe(404);
    const withCookie = request("owner", "/sync/notices", { headers: { cookie: "session=1" } });
    expect((await h(withCookie)).status).toBe(404);
    expect((await h(request("owner", "/sync/notices", { method: "PUT" }))).status).toBe(405);
  });

  it("never lets a computer post a notice as the server", async () => {
    const { h } = await relay();
    const response = await post(h, "owner", notice({ originInstallId: "server" }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("reserved for the server");
    expect((await pull(h, "owner")).notices).toEqual([]);
  });
});

describe("notices for someone else", () => {
  it("withdraws a sender's run failure copies without granting recipients that authority", async () => {
    const { h } = await sharedTrip();
    expect((await post(h, "owner", notice())).status).toBe(200);
    expect((await post(h, "owner", notice({ recipientUserId: "ana" }))).status).toBe(200);
    const ownerId = (await pull(h, "owner")).notices[0]!.noticeId;
    const copyId = (await pull(h, "ana")).notices[0]!.noticeId;
    expect(
      (
        await h(
          request(
            "ana",
            "/sync/notices/marks",
            jsonBody({ marks: [{ noticeId: ownerId, mark: "dismissed", withdraw: true }] }),
          ),
        )
      ).status,
    ).toBe(200);
    expect((await pull(h, "owner")).notices[0]!.dismissedAtMs).toBeNull();
    expect((await pull(h, "ana")).notices[0]!.dismissedAtMs).toBeNull();
    await h(
      request(
        "owner",
        "/sync/notices/marks",
        jsonBody({ marks: [{ noticeId: ownerId, mark: "dismissed" }] }),
      ),
    );
    expect((await pull(h, "ana")).notices[0]!.dismissedAtMs).toBeNull();
    await h(
      request(
        "owner",
        "/sync/notices/marks",
        jsonBody({ marks: [{ noticeId: ownerId, mark: "dismissed", withdraw: true }] }),
      ),
    );
    expect(
      (await pull(h, "ana")).notices.find((row) => row.noticeId === copyId)?.dismissedAtMs,
    ).toBe(clock);
  });
  it("lets the owner send to a grantee and never shows the grantee the workspace id", async () => {
    const { h, shareId } = await sharedTrip();
    expect((await post(h, "owner", notice({ recipientUserId: "ana" }))).status).toBe(200);

    const [row] = (await pull(h, "ana")).notices;
    expect(row).toMatchObject({
      noticeId: "from:owner:automation-failed:run-1",
      workspaceId: null,
      recipientShareId: shareId,
      senderUserId: "owner",
      senderLabel: "Name owner",
      senderKind: "automation",
      target: { path: "trip/tasks", automation: "finished-date" },
    });
    expect((await pull(h, "owner")).notices).toEqual([]);
  });

  it("refuses when either person cannot read the target", async () => {
    const { h, storage, shareId } = await sharedTrip();
    grant({ paths: ["budget"], recipientUserId: "ben" });
    const viaShare = { workspaceId: undefined, shareId };

    await expectRefused(
      await post(h, "owner", notice({ recipientUserId: "ana", target: { path: "budget/q3" } })),
    );
    await expectRefused(
      await post(h, "ana", notice({ ...viaShare, target: { path: "budget/q3" } })),
    );
    // Ben reads budget but not trip.
    await expectRefused(await post(h, "ana", notice({ ...viaShare, recipientUserId: "ben" })));
    await expectRefused(await post(h, "stranger", notice()));
    await expectRefused(await post(h, "stranger", notice(viaShare)));
    await expectRefused(await post(h, "owner", notice({ recipientUserId: "stranger" })));
    await expectRefused(
      await post(h, "ana", notice({ workspaceId: undefined, shareId: "share-none" })),
    );
    // No path to check, a path spelled another way, or a kind only its sender receives.
    await expectRefused(await post(h, "owner", notice({ recipientUserId: "ana", target: {} })));
    await expectRefused(
      await post(
        h,
        "owner",
        notice({ recipientUserId: "ana", target: { path: "trip/../trip/tasks" } }),
      ),
    );
    await expectRefused(
      await post(h, "owner", notice({ recipientUserId: "ana", kind: "agent-run" })),
    );

    expect(storage.revokeShare(shareId, clock)).toBe(true);
    await expectRefused(await post(h, "owner", notice({ recipientUserId: "ana" })));
    await expectRefused(await post(h, "ana", notice(viaShare)));

    expect(countRows(storagePath(storage), "sync_relay_notices")).toBe(0);
  });

  it("lets a person who opened a public link receive notices but not send them", async () => {
    const { h, storage, shareId } = await sharedTrip();
    seedLinkGrant(storage, {
      grantId: "link-1",
      shareId,
      secretHash: sha256("secret"),
      access: "edit",
    });
    expect(
      seedDependentGrant(storage, {
        shareId,
        parentGrantId: "link-1",
        grantId: "from-link-lee",
        principalUserId: "lee",
        createdAtMs: clock,
      }).ok,
    ).toBe(true);

    await expectRefused(await post(h, "lee", notice({ workspaceId: undefined, shareId })));
    await expectRefused(
      await post(h, "lee", notice({ workspaceId: undefined, shareId, recipientUserId: "ana" })),
    );
    expect((await post(h, "owner", notice({ recipientUserId: "lee" }))).status).toBe(200);
    expect((await pull(h, "lee")).notices).toHaveLength(1);
    expect(
      (await post(h, "lee", notice({ kind: "agent-run", recipientUserId: "lee" }))).status,
    ).toBe(200);
  });

  it("scopes a notice id to its sender", async () => {
    const { h } = await sharedTrip();
    grant({ paths: ["trip"], recipientUserId: "ben" });
    const shared = notice({ recipientUserId: "ana", noticeId: "automation-failed:x" });

    expect(
      (
        await post(h, "ben", {
          ...shared,
          workspaceId: undefined,
          shareId: "share-1",
        } as PostNoticeRequest)
      ).status,
    ).toBe(200);
    expect((await post(h, "owner", shared)).status).toBe(200);
    expect(
      (
        await post(
          h,
          "ana",
          notice({ recipientUserId: "ana", noticeId: "automation-failed:x", kind: "mention" }),
        )
      ).status,
    ).toBe(200);
    // The owner's second computer posts the same notice once.
    expect((await post(h, "owner", { ...shared, title: "From another computer" })).status).toBe(
      200,
    );

    const rows = await pullAll(h, "ana");
    expect(rows.map((row) => [row.noticeId, row.senderUserId, row.title]).sort()).toEqual([
      ["automation-failed:x", "ana", "Stamp the finish date failed"],
      ["from:ben:automation-failed:x", "ben", "Stamp the finish date failed"],
      ["from:owner:automation-failed:x", "owner", "Stamp the finish date failed"],
    ]);
    await mark(h, "ana", [{ noticeId: "from:owner:automation-failed:x", mark: "read" }]);
    expect((await pullAll(h, "ana")).find((row) => row.senderUserId === "owner")?.readAtMs).toBe(
      clock,
    );

    const squat = await post(
      h,
      "ana",
      notice({ recipientUserId: "ana", kind: "mention", noticeId: "from:owner:y" }),
    );
    expect(squat.status).toBe(400);
  });
});

describe("limits on notices from other people", () => {
  it("rate-limits posts to other people per sender", async () => {
    const limiter = new TokenBucketLimiter(2, 0.001, 10);
    const { h } = await sharedTrip({ noticePostRateLimiter: limiter });
    const toAna = (id: string) => notice({ recipientUserId: "ana", noticeId: id });
    expect((await post(h, "owner", toAna("a"))).status).toBe(200);
    expect((await post(h, "owner", toAna("b"))).status).toBe(200);
    await expectRateLimited(await post(h, "owner", toAna("c")));
    expect((await post(h, "owner", notice({ kind: "agent-run", noticeId: "d" }))).status).toBe(200);
    expect(
      (await post(h, "ana", notice({ workspaceId: undefined, shareId: "share-0", noticeId: "e" })))
        .status,
    ).toBe(200);
  });
});

describe("pulling changes", () => {
  it("serves read and dismissed as new changes after the cursor", async () => {
    const { h } = await relay();
    for (const id of ["a", "b", "c"]) {
      await post(h, "owner", notice({ kind: "mention", noticeId: id }));
    }
    const first = await pull(h, "owner");
    expect(first.notices.map((row) => [row.noticeId, row.changeSeq])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);

    clock = 20_000;
    await mark(h, "owner", [
      { noticeId: "a", mark: "read" },
      { noticeId: "b", mark: "dismissed" },
      { noticeId: "missing", mark: "read" },
    ]);
    const changes = await pull(h, "owner", first.nextCursor);
    expect(changes.replace).toBe(false);
    expect(
      changes.notices.map((row) => [row.noticeId, row.changeSeq, row.readAtMs, row.dismissedAtMs]),
    ).toEqual([
      ["a", 4, 20_000, null],
      ["b", 5, null, 20_000],
    ]);
    expect(changes.nextCursor).toBe("5");

    clock = 30_000;
    await mark(h, "owner", [
      { noticeId: "a", mark: "read" },
      { noticeId: "b", mark: "read" },
      { noticeId: "b", mark: "dismissed" },
    ]);
    expect(await pull(h, "owner", changes.nextCursor)).toEqual({
      notices: [],
      nextCursor: "5",
      hasMore: false,
      replace: false,
      personalAgentsRevision: 0,
    });

    await mark(h, "owner", [{ noticeId: "a", mark: "dismissed" }]);
    const last = await pull(h, "owner", "5");
    expect(last.notices.map((row) => [row.noticeId, row.readAtMs, row.dismissedAtMs])).toEqual([
      ["a", 20_000, 30_000],
    ]);
  });

  it("marks only the caller's own rows", async () => {
    const { h } = await relay();
    await post(h, "owner", notice({ kind: "mention", noticeId: "a" }));
    await mark(h, "ana", [{ noticeId: "a", mark: "dismissed" }]);
    expect((await pull(h, "owner")).notices[0]?.dismissedAtMs).toBeNull();
  });

  it("keeps the list across a relay restart", async () => {
    const { h, storage } = await relay();
    await post(h, "owner", notice({ kind: "mention", noticeId: "a" }));
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = testHandler(reopenTestStorage(path), { nowMs: () => clock });
    expect((await pull(reopened, "owner")).notices.map((row) => row.noticeId)).toEqual(["a"]);
  });
});

describe("notices after access ends", () => {
  it("digests the owner check the access check makes on each grant", async () => {
    const { storage } = await sharedTrip();
    const reads = noticeReachReads(storage as unknown as StorageContext, "ana");
    expect(reads.some((read) => read.method === "workspaces.isOwnedBy")).toBe(true);
  });

  it("digests the member check the access check makes on a workspace grant", async () => {
    const { storage } = await relay();
    expect(
      storage.members.invite({
        workspaceId: WORKSPACE,
        actorUserId: "owner",
        workspaceName: "Trip",
        email: "ana@example.test",
        recipientUserId: "ana",
        newMemberId: () => "member-ana",
        newGrantId: () => "grant-ana",
        newShareId: () => "share-members",
        nowMs: clock,
      }),
    ).toMatchObject({ ok: true });
    const reads = noticeReachReads(storage as unknown as StorageContext, "ana");
    expect(reads.some((read) => read.method === "members.grantRole")).toBe(true);
  });

  it("moves a notice to another grant that admits it, or drops its target", async () => {
    const { h, storage, shareId } = await sharedTrip();
    const tasksShare = grant({ paths: ["trip/tasks"], recipientUserId: "ana" });
    await post(
      h,
      "owner",
      notice({ recipientUserId: "ana", noticeId: "tasks", target: { path: "trip/tasks/pack" } }),
    );
    await post(
      h,
      "owner",
      notice({ recipientUserId: "ana", noticeId: "notes", target: { path: "trip/notes" } }),
    );
    const before = await pull(h, "ana");
    expect(before.notices.map((row) => row.recipientShareId)).toEqual([shareId, shareId]);

    expect(storage.revokeShare(shareId, clock)).toBe(true);
    const after = await pull(h, "ana", before.nextCursor);
    expect(after.replace).toBe(false);
    expect(
      after.notices.map((row) => [row.noticeId, row.recipientShareId, row.target, row.title]),
    ).toEqual([
      ["from:owner:tasks", tasksShare, { path: "trip/tasks/pack" }, "Stamp the finish date failed"],
      ["from:owner:notes", shareId, null, "Stamp the finish date failed"],
    ]);
    expect(after.notices.every((row) => row.changeSeq > Number(before.nextCursor))).toBe(true);

    expect((await pull(h, "ana", after.nextCursor)).notices).toEqual([]);
    expect(storage.revokeShare(tasksShare, clock)).toBe(true);
    const last = await pull(h, "ana", after.nextCursor);
    expect(last.notices.map((row) => [row.noticeId, row.target])).toEqual([
      ["from:owner:tasks", null],
    ]);
  });
});

describe("notice retention", () => {
  it("drops unread, read, and dismissed rows after their retention", async () => {
    const { h, storage } = await relay();
    for (const id of ["unread", "read", "dismissed"]) {
      await post(h, "owner", notice({ kind: "mention", noticeId: id }));
    }
    await mark(h, "owner", [
      { noticeId: "read", mark: "read" },
      { noticeId: "dismissed", mark: "dismissed" },
    ]);
    const start = clock;
    const ids = async () => (await pull(h, "owner")).notices.map((row) => row.noticeId);

    clock = start + NOTICE_DISMISSED_RETENTION_MS - 1;
    expect(await ids()).toEqual(["unread", "read", "dismissed"]);
    clock = start + NOTICE_DISMISSED_RETENTION_MS;
    expect(await ids()).toEqual(["unread", "read"]);
    clock = start + NOTICE_READ_RETENTION_MS;
    expect(await ids()).toEqual(["unread"]);
    clock = start + NOTICE_UNREAD_RETENTION_MS;
    expect(await ids()).toEqual([]);

    await mark(h, "owner", [{ noticeId: "unread", mark: "read" }]);
    expect(await ids()).toEqual([]);
    const path = storagePath(storage);
    expect(countRows(path, "sync_relay_notices")).toBe(3);
    await post(h, "owner", notice({ kind: "mention", noticeId: "fresh" }));
    expect(countRows(path, "sync_relay_notices")).toBe(1);
  });
});
